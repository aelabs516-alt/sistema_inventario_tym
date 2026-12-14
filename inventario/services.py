"""
Servicios transaccionales para Facturación (Cotización, Pre-Factura, Factura De Venta)
y Salidas de Inventario:
1. Asignación atómica de consecutivos bajo concurrencia con SELECT ... FOR UPDATE
   sobre DocumentSequence y reintento controlado ante colisiones.
2. Prevención de doble envío mediante validación y persistencia de idempotency_key (UUID).
3. Ejecución atómica de movimientos de inventario (Salida + validación de stock/seriales
   + Factura De Venta asociada + despacho de Reserva) dentro de la misma transacción.
4. Aislamiento total por petición y usuario autenticado (sin estado compartido en memoria).
"""

import hashlib
import json
import random
import re
import time
import unicodedata
from typing import Any, Dict, List, Optional, Set, Tuple

from django.db import IntegrityError, OperationalError, transaction
from django.db.models import Max
from django.utils import timezone

from .models import (
    FACTURA_TYPE_SPECS,
    SALIDA_SERIES_SPECS,
    DocumentSequence,
    Factura,
    IdempotencyRecord,
    Ingreso,
    Product,
    Reserva,
    Salida,
    Traslado,
    extract_factura_consecutive,
    extract_salida_series_and_consecutive,
    normalize_factura_doc_type,
)

_IDEMPOTENCY_KEY_RE = re.compile(r'^[A-Za-z0-9._:-]{8,128}$')
MAX_CONCURRENCY_RETRIES = 6


class BillingValidationError(ValueError):
    """Error de validación de reglas de negocio o formato (HTTP 400)."""


class ConcurrencyConflictError(Exception):
    """Conflicto de estado, stock, seriales o llave de idempotencia (HTTP 409)."""


def extract_and_validate_idempotency_key(
    payload: Optional[Dict[str, Any]],
    request=None,
    required: bool = True,
) -> Optional[str]:
    raw_key = None
    if isinstance(payload, dict):
        raw_key = payload.get('idempotency_key') or payload.get('idempotencyKey')
    if not raw_key and request is not None:
        raw_key = (
            request.META.get('HTTP_X_IDEMPOTENCY_KEY')
            or request.META.get('HTTP_IDEMPOTENCY_KEY')
        )

    clean_key = str(raw_key or '').strip()
    if not clean_key:
        if required:
            raise BillingValidationError(
                "Falta idempotency_key obligatoria para procesar la creación del documento de forma segura."
            )
        return None

    if not _IDEMPOTENCY_KEY_RE.match(clean_key):
        raise BillingValidationError(
            "Formato de idempotency_key inválido (debe tener entre 8 y 128 caracteres alfanuméricos o UUID)."
        )
    return clean_key


def _strip_volatile_fields(obj: Any) -> Any:
    volatile_keys = {
        'id',
        'idempotency_key',
        'idempotencyKey',
        'salidaId',
        'facturaId',
        'createdBy',
        'createdAt',
        '_isEdit',
    }
    if isinstance(obj, dict):
        return {
            k: _strip_volatile_fields(v)
            for k, v in sorted(obj.items())
            if k not in volatile_keys
        }
    if isinstance(obj, list):
        return [_strip_volatile_fields(x) for x in obj]
    return obj


def compute_request_fingerprint(scope: str, payload: Dict[str, Any]) -> str:
    canonical = json.dumps(
        {'scope': scope, 'payload': _strip_volatile_fields(payload)},
        sort_keys=True,
        ensure_ascii=False,
        separators=(',', ':'),
    )
    return hashlib.sha256(canonical.encode('utf-8')).hexdigest()


def _compute_existing_max_for_sequence(doc_type_key: str) -> int:
    if doc_type_key in FACTURA_TYPE_SPECS:
        spec = FACTURA_TYPE_SPECS[doc_type_key]
        agg = Factura.objects.filter(doc_type=doc_type_key).aggregate(m=Max('consecutive_number'))
        db_max = int(agg['m'] or 0)
        return max(spec['base_number'], db_max)

    if doc_type_key in SALIDA_SERIES_SPECS:
        spec = SALIDA_SERIES_SPECS[doc_type_key]
        agg = Salida.objects.filter(series=spec['series']).aggregate(m=Max('consecutive_number'))
        db_max = int(agg['m'] or 0)
        return max(spec['base_number'], db_max)

    raise BillingValidationError(f"Tipo de secuencia desconocido: {doc_type_key}")


def _get_sequence_spec(doc_type_key: str) -> Dict[str, Any]:
    if doc_type_key in FACTURA_TYPE_SPECS:
        return FACTURA_TYPE_SPECS[doc_type_key]
    if doc_type_key in SALIDA_SERIES_SPECS:
        return SALIDA_SERIES_SPECS[doc_type_key]
    raise BillingValidationError(f"Tipo de documento no soportado: {doc_type_key}")


def _ensure_and_lock_sequences(doc_type_keys: List[str]) -> Dict[str, DocumentSequence]:
    """
    Bloquea en orden determinístico (alfabético) las filas requeridas en DocumentSequence
    usando SELECT ... FOR UPDATE dentro de una transacción activa para eliminar deadlocks
    y serializar la asignación de consecutivos y verificación de inventario.
    """
    locked: Dict[str, DocumentSequence] = {}
    for key in sorted(set(doc_type_keys)):
        spec = _get_sequence_spec(key)
        seq = DocumentSequence.objects.select_for_update().filter(doc_type=key).first()
        if seq is None:
            seed_last = _compute_existing_max_for_sequence(key)
            try:
                with transaction.atomic():
                    DocumentSequence.objects.create(
                        doc_type=key,
                        prefix=spec['prefix'],
                        last_number=seed_last,
                        padding=spec['padding'],
                    )
            except IntegrityError:
                pass
            seq = DocumentSequence.objects.select_for_update().get(doc_type=key)
        locked[key] = seq
    return locked


def _allocate_from_locked_sequence(seq: DocumentSequence) -> Tuple[str, int]:
    doc_type_key = seq.doc_type
    spec = _get_sequence_spec(doc_type_key)
    db_max = _compute_existing_max_for_sequence(doc_type_key)
    next_num = max(int(seq.last_number or 0), db_max, spec['base_number']) + 1

    target_model = Factura if doc_type_key in FACTURA_TYPE_SPECS else Salida
    candidate_id = f"{seq.prefix}-{str(next_num).zfill(seq.padding)}"

    while target_model.objects.filter(id=candidate_id).exists():
        next_num += 1
        candidate_id = f"{seq.prefix}-{str(next_num).zfill(seq.padding)}"

    seq.last_number = next_num
    seq.save(update_fields=['last_number', 'updated_at'])
    return candidate_id, next_num


def sync_sequence_floor_if_needed(doc_type_key: Optional[str], consecutive_number: Optional[int]) -> None:
    """
    Mantiene sincronizado el piso de DocumentSequence si se importa o inserta un registro
    por vía administrativa con un número superior al contador actual.
    """
    if not doc_type_key or consecutive_number is None:
        return
    if doc_type_key not in FACTURA_TYPE_SPECS and doc_type_key not in SALIDA_SERIES_SPECS:
        return
    seqs = _ensure_and_lock_sequences([doc_type_key])
    seq = seqs[doc_type_key]
    if consecutive_number > int(seq.last_number or 0):
        seq.last_number = consecutive_number
        seq.save(update_fields=['last_number', 'updated_at'])


def get_next_consecutive_preview(raw_doc_type: str) -> Dict[str, Any]:
    """
    Calcula una vista previa de solo lectura del próximo consecutivo estimado desde BD,
    sin reservar ni quemar numeración antes de confirmar el guardado.
    """
    if str(raw_doc_type or '').strip().lower() == 'salida':
        doc_type_key = 'Salida'
    else:
        doc_type_key = normalize_factura_doc_type(raw_doc_type)
        if not doc_type_key:
            raise BillingValidationError(f"Tipo de documento inválido: {raw_doc_type}")

    spec = _get_sequence_spec(doc_type_key)
    seq = DocumentSequence.objects.filter(doc_type=doc_type_key).first()
    seq_last = int(seq.last_number) if seq else 0
    db_max = _compute_existing_max_for_sequence(doc_type_key)
    next_num = max(seq_last, db_max, spec['base_number']) + 1
    padding = int(seq.padding) if seq else spec['padding']
    prefix = seq.prefix if seq else spec['prefix']
    formatted = f"{prefix}-{str(next_num).zfill(padding)}"
    return {
        'docType': doc_type_key,
        'prefix': prefix,
        'nextNumber': next_num,
        'nextId': formatted,
    }


def _check_existing_idempotency_record(
    idem_key: str,
    scope: str,
    user_id: str,
    req_hash: str,
) -> Optional[Dict[str, Any]]:
    rec = IdempotencyRecord.objects.filter(idempotency_key=idem_key).first()
    if rec is None:
        return None

    if rec.scope != scope or rec.request_hash != req_hash:
        raise ConcurrencyConflictError(
            "La llave de idempotencia ya fue utilizada para una operación o documento distinto. "
            "Recargue el formulario e intente nuevamente."
        )

    if rec.user_id.lower() != str(user_id or '').strip().lower():
        raise ConcurrencyConflictError(
            "La llave de idempotencia pertenece a otra sesión de usuario."
        )

    replay_payload = dict(rec.response_payload) if isinstance(rec.response_payload, dict) else {}
    replay_payload['idempotent_replay'] = True
    return replay_payload


def _validate_and_normalize_factura_payload(
    raw_doc: Dict[str, Any],
    allow_me_with_salida: bool = False,
) -> Tuple[str, Dict[str, Any]]:
    if not isinstance(raw_doc, dict):
        raise BillingValidationError("Los datos del documento deben ser un objeto JSON.")

    canonical_type = normalize_factura_doc_type(raw_doc.get('docType'))
    if not canonical_type:
        raise BillingValidationError(
            "Tipo de documento inválido. Use 'Cotización', 'Pre-Factura' o 'Factura De Venta'."
        )

    client_name = str(raw_doc.get('client') or '').strip().upper()
    nit = str(raw_doc.get('nit') or '').strip().upper()
    date_val = str(raw_doc.get('date') or '').strip()
    if not client_name or not nit or not date_val:
        raise BillingValidationError("Fecha, Nombre/Razón Social y NIT/C.C. son obligatorios.")

    raw_items = raw_doc.get('items')
    if not isinstance(raw_items, list) or len(raw_items) == 0:
        raise BillingValidationError("El documento debe incluir al menos un ítem.")

    normalized_items: List[Dict[str, Any]] = []
    computed_total = 0
    for idx, item in enumerate(raw_items):
        if not isinstance(item, dict):
            raise BillingValidationError(f"El ítem #{idx + 1} tiene un formato inválido.")
        row_type = str(item.get('rowType') or 'catalog').strip()
        if row_type not in ('catalog', 'shipping', 'custom'):
            row_type = 'catalog'
        desc = "Envío" if row_type == 'shipping' else str(item.get('desc') or '').strip().upper()
        if not desc:
            raise BillingValidationError(f"El ítem #{idx + 1} debe tener descripción o producto seleccionado.")

        try:
            qty = int(item.get('qty') or 0)
        except (TypeError, ValueError):
            qty = 0
        if qty < 1:
            raise BillingValidationError(f"La cantidad del ítem '{desc}' debe ser mayor o igual a 1.")

        try:
            unit_price = float(item.get('unitPrice') or 0)
            discount = float(item.get('discount') or 0)
        except (TypeError, ValueError):
            raise BillingValidationError(f"Valores numéricos inválidos en el ítem '{desc}'.")

        if unit_price < 0 or discount < 0:
            raise BillingValidationError(f"Los valores monetarios no pueden ser negativos en '{desc}'.")
        if discount > unit_price:
            raise BillingValidationError(
                f"El valor de descuento no puede superar el valor unitario en '{desc}'."
            )

        computed_total += qty * (unit_price - discount)
        normalized_items.append({
            'rowType': row_type,
            'qty': qty,
            'desc': desc,
            'unitPrice': int(round(unit_price)) if unit_price == int(unit_price) else unit_price,
            'discount': int(round(discount)) if discount == int(discount) else discount,
        })

    # Regla de negocio: Factura De Venta de productos ME / Accesorios ME exige venta asociada
    if canonical_type == 'Factura De Venta' and not allow_me_with_salida and not raw_doc.get('salidaId'):
        me_names: Set[str] = set()
        for p_data in Product.objects.only('data').values_list('data', flat=True):
            if isinstance(p_data, dict) and p_data.get('category') in ('ME', 'Accesorios ME'):
                p_name = str(p_data.get('name') or '').strip().upper()
                if p_name:
                    me_names.add(p_name)
        for it in normalized_items:
            if it['rowType'] == 'catalog' and it['desc'].upper() in me_names:
                raise BillingValidationError(
                    "No se puede generar una Factura de Venta de productos ME o Accesorios ME "
                    "sin registrar primero la venta en el módulo Ventas."
                )

    clean_doc: Dict[str, Any] = {
        'date': date_val,
        'docType': canonical_type,
        'client': client_name,
        'nit': nit,
        'direccion': str(raw_doc.get('direccion') or '').strip().upper(),
        'telefono': str(raw_doc.get('telefono') or '').strip(),
        'departamento': str(raw_doc.get('departamento') or '').strip(),
        'ciudad': str(raw_doc.get('ciudad') or '').strip(),
        'correo': str(raw_doc.get('correo') or '').strip().upper(),
        'observaciones': str(raw_doc.get('observaciones') or '').strip().upper(),
        'items': normalized_items,
        'total': int(round(computed_total)) if computed_total == int(computed_total) else computed_total,
    }
    return canonical_type, clean_doc


def _is_damaged_condition(raw_condition: Any) -> bool:
    text = str(raw_condition or '').strip().lower()
    if not text:
        return False
    normalized = ''.join(
        ch for ch in unicodedata.normalize('NFD', text)
        if unicodedata.category(ch) != 'Mn'
    )
    return normalized == 'danado'


def _extract_doc_numeric_order(doc_id: Any) -> int:
    m = re.search(r'(\d+)$', str(doc_id or '').strip())
    return int(m.group(1)) if m else 0


def _inventory_event_sort_key(
    doc_id: str,
    data: Dict[str, Any],
    created_at: Any,
    kind_priority: int,
) -> Tuple[str, str, int, int, str]:
    date_str = str(data.get('date') or '').strip()[:10]
    raw_created = data.get('createdAt')
    if raw_created:
        created_iso = str(raw_created).strip()
    elif created_at is not None and hasattr(created_at, 'isoformat'):
        created_iso = created_at.isoformat()
    else:
        created_iso = ''
    return (date_str, created_iso, kind_priority, _extract_doc_numeric_order(doc_id), str(doc_id or ''))


def _load_products_catalog_by_sku(target_skus: Optional[Set[str]] = None) -> Dict[str, Dict[str, Any]]:
    upper_targets = {s.strip().upper() for s in target_skus if str(s or '').strip()} if target_skus is not None else None
    catalog: Dict[str, Dict[str, Any]] = {}
    if upper_targets is not None and not upper_targets:
        return catalog
    for pid, pdata in Product.objects.only('id', 'data').values_list('id', 'data'):
        d = pdata if isinstance(pdata, dict) else {}
        rec_sku = str(d.get('sku') or pid or '').strip().upper()
        if not rec_sku:
            continue
        if upper_targets is None or rec_sku in upper_targets:
            catalog[rec_sku] = d
    return catalog


def _compute_live_stock_and_serials(
    target_skus: Optional[Set[str]] = None,
    exclude_doc: Optional[Tuple[str, str]] = None,
    catalog_by_sku: Optional[Dict[str, Dict[str, Any]]] = None,
    sync_me_stock_with_serials: bool = True,
) -> Tuple[Dict[str, Dict[str, int]], Dict[str, Dict[str, Set[str]]]]:
    """
    Calcula en tiempo real desde la BD el stock neto y seriales disponibles por (sku, bodega)
    mediante reproducción cronológica determinística (Ingresos sanos -> Traslados -> Salidas).
    - Excluye ingresos con condición 'Dañado' tanto del stock como de los seriales vendibles.
    - Normaliza espacios en SKU, bodega y seriales.
    - Para productos categoría ME, sincroniza el stock vendible con el conteo real de seriales
      disponibles en cada bodega para evitar cualquier desfase con el módulo de Ventas.
    """
    normalized_targets = (
        {str(s).strip() for s in target_skus if str(s or '').strip()}
        if target_skus is not None
        else None
    )
    stock: Dict[str, Dict[str, int]] = {sku: {} for sku in (normalized_targets or set())}
    serials: Dict[str, Dict[str, Set[str]]] = {sku: {} for sku in (normalized_targets or set())}

    def ensure_bucket(sku: str, wh: str):
        if sku not in stock:
            stock[sku] = {}
        if wh not in stock[sku]:
            stock[sku][wh] = 0
        if sku not in serials:
            serials[sku] = {}
        if wh not in serials[sku]:
            serials[sku][wh] = set()

    excl_kind = exclude_doc[0] if exclude_doc else None
    excl_id = str(exclude_doc[1]) if exclude_doc else None

    events: List[Tuple[Tuple[str, str, int, int, str], str, Dict[str, Any]]] = []

    for doc_id, d, created_at in Ingreso.objects.only('id', 'data', 'created_at').values_list('id', 'data', 'created_at'):
        if not isinstance(d, dict):
            continue
        if excl_kind == 'ingresos' and str(doc_id) == excl_id:
            continue
        events.append((_inventory_event_sort_key(doc_id, d, created_at, 0), 'ingresos', d))

    for doc_id, d, created_at in Traslado.objects.only('id', 'data', 'created_at').values_list('id', 'data', 'created_at'):
        if not isinstance(d, dict):
            continue
        if excl_kind == 'traslados' and str(doc_id) == excl_id:
            continue
        events.append((_inventory_event_sort_key(doc_id, d, created_at, 1), 'traslados', d))

    for doc_id, d, created_at in Salida.objects.only('id', 'data', 'created_at').values_list('id', 'data', 'created_at'):
        if not isinstance(d, dict):
            continue
        if excl_kind == 'salidas' and str(doc_id) == excl_id:
            continue
        events.append((_inventory_event_sort_key(doc_id, d, created_at, 2), 'salidas', d))

    events.sort(key=lambda entry: entry[0])

    seen_skus: Set[str] = set(normalized_targets or set())

    for _, kind, d in events:
        if kind == 'ingresos':
            wh = str(d.get('warehouse') or '').strip()
            if not wh or _is_damaged_condition(d.get('condition')):
                continue
            for item in (d.get('items') or []):
                if not isinstance(item, dict):
                    continue
                sku = str(item.get('sku') or '').strip()
                if not sku or (normalized_targets is not None and sku not in normalized_targets):
                    continue
                seen_skus.add(sku)
                ensure_bucket(sku, wh)
                stock[sku][wh] += int(item.get('qty') or 0)
                for s in (item.get('serials') or []):
                    s_clean = str(s or '').strip()
                    if s_clean:
                        serials[sku][wh].add(s_clean)

        elif kind == 'traslados':
            orig = str(d.get('originWarehouse') or '').strip()
            dest = str(d.get('destWarehouse') or '').strip()
            for item in (d.get('items') or []):
                if not isinstance(item, dict):
                    continue
                sku = str(item.get('sku') or '').strip()
                if not sku or (normalized_targets is not None and sku not in normalized_targets):
                    continue
                seen_skus.add(sku)
                qty = int(item.get('qty') or 0)
                if orig:
                    ensure_bucket(sku, orig)
                    stock[sku][orig] -= qty
                    for s in (item.get('serials') or []):
                        s_clean = str(s or '').strip()
                        if s_clean:
                            serials[sku][orig].discard(s_clean)
                if dest:
                    ensure_bucket(sku, dest)
                    stock[sku][dest] += qty
                    for s in (item.get('serials') or []):
                        s_clean = str(s or '').strip()
                        if s_clean:
                            serials[sku][dest].add(s_clean)

        elif kind == 'salidas':
            doc_wh = str(d.get('warehouse') or '').strip()
            for item in (d.get('items') or []):
                if not isinstance(item, dict):
                    continue
                sku = str(item.get('sku') or '').strip()
                if not sku or (normalized_targets is not None and sku not in normalized_targets):
                    continue
                wh = str(doc_wh or item.get('warehouse') or '').strip()
                if not wh:
                    continue
                seen_skus.add(sku)
                ensure_bucket(sku, wh)
                stock[sku][wh] -= int(item.get('qty') or 0)
                for s in (item.get('serials') or []):
                    s_clean = str(s or '').strip()
                    if s_clean:
                        serials[sku][wh].discard(s_clean)

    if sync_me_stock_with_serials and seen_skus:
        catalog = catalog_by_sku if catalog_by_sku is not None else _load_products_catalog_by_sku(seen_skus)
        for sku in seen_skus:
            prod = catalog.get(sku.upper(), {})
            if str(prod.get('category') or '').strip() == 'ME':
                all_whs = set(stock.get(sku, {}).keys()) | set(serials.get(sku, {}).keys())
                for wh in all_whs:
                    ensure_bucket(sku, wh)
                    stock[sku][wh] = len(serials[sku][wh])

    return stock, serials


def validate_inventory_document_mutation(
    resource_name: str,
    doc_id: str,
    data: Dict[str, Any],
    existing_obj: Optional[Any] = None,
) -> Dict[str, Any]:
    """
    Normaliza y valida consistencia de stock y seriales ME en mutaciones directas (POST/PUT)
    sobre ingresos, traslados y salidas para impedir que vuelvan a desfasarse qty y serials.
    """
    if resource_name not in ('ingresos', 'traslados', 'salidas') or not isinstance(data, dict):
        return data

    normalized = dict(data)
    for wh_key in ('warehouse', 'originWarehouse', 'destWarehouse'):
        if wh_key in normalized and isinstance(normalized[wh_key], str):
            normalized[wh_key] = normalized[wh_key].strip()

    if existing_obj is None and resource_name in ('ingresos', 'traslados') and not normalized.get('createdAt'):
        normalized['createdAt'] = timezone.now().isoformat()
    elif existing_obj is not None and isinstance(existing_obj.data, dict):
        if existing_obj.data.get('createdAt') and not normalized.get('createdAt'):
            normalized['createdAt'] = existing_obj.data['createdAt']

    raw_items = normalized.get('items')
    if not isinstance(raw_items, list):
        return normalized

    target_skus: Set[str] = set()
    for it in raw_items:
        if isinstance(it, dict):
            sku = str(it.get('sku') or '').strip()
            if sku:
                target_skus.add(sku)

    if existing_obj is not None and isinstance(existing_obj.data, dict):
        for it in (existing_obj.data.get('items') or []):
            if isinstance(it, dict):
                sku = str(it.get('sku') or '').strip()
                if sku:
                    target_skus.add(sku)

    catalog = _load_products_catalog_by_sku(target_skus)

    clean_items: List[Dict[str, Any]] = []
    me_serials_in_doc: Dict[str, List[str]] = {}
    me_qty_by_sku: Dict[str, int] = {}

    for idx, it in enumerate(raw_items):
        if not isinstance(it, dict):
            raise BillingValidationError(f"El ítem #{idx + 1} del documento {doc_id} es inválido.")
        sku = str(it.get('sku') or '').strip()
        if not sku:
            raise BillingValidationError(f"El ítem #{idx + 1} del documento {doc_id} no tiene SKU.")
        try:
            qty = int(it.get('qty') or 0)
        except (TypeError, ValueError):
            qty = 0
        if qty < 1:
            raise BillingValidationError(f"La cantidad para el SKU '{sku}' debe ser mayor a 0.")

        prod = catalog.get(sku.upper(), {})
        authoritative_cat = str(prod.get('category') or it.get('category') or '').strip()
        raw_serials = [str(s).strip() for s in (it.get('serials') or []) if str(s).strip()]

        if len(raw_serials) != len(set(raw_serials)):
            raise BillingValidationError(f"Hay seriales repetidos en el ítem '{sku}' del documento {doc_id}.")

        if authoritative_cat == 'ME':
            if len(raw_serials) != qty:
                raise BillingValidationError(
                    f"El producto categoría ME '{sku}' requiere exactamente {qty} serial(es) únicos "
                    f"(recibidos: {len(raw_serials)}). Ajuste los seriales antes de guardar."
                )
            bucket = me_serials_in_doc.setdefault(sku, [])
            for s in raw_serials:
                if s in bucket:
                    raise BillingValidationError(
                        f"El serial '{s}' está duplicado dentro del mismo documento {doc_id} para '{sku}'."
                    )
                bucket.append(s)
            me_qty_by_sku[sku] = me_qty_by_sku.get(sku, 0) + qty

        clean_it = dict(it)
        clean_it['sku'] = sku
        clean_it['qty'] = qty
        if authoritative_cat:
            clean_it['category'] = authoritative_cat
        if isinstance(clean_it.get('warehouse'), str):
            clean_it['warehouse'] = clean_it['warehouse'].strip()
        clean_it['serials'] = raw_serials
        clean_items.append(clean_it)

    normalized['items'] = clean_items

    if resource_name == 'traslados':
        orig = str(normalized.get('originWarehouse') or '').strip()
        dest = str(normalized.get('destWarehouse') or '').strip()
        if orig and dest and orig == dest:
            raise BillingValidationError("Las bodegas de origen y destino del traslado deben ser diferentes.")

    if not me_serials_in_doc and existing_obj is None:
        return normalized

    exclude_ref = (resource_name, str(existing_obj.id)) if existing_obj is not None else None
    live_stock, live_serials = _compute_live_stock_and_serials(
        target_skus,
        exclude_doc=exclude_ref,
        catalog_by_sku=catalog,
    )

    if resource_name == 'ingresos':
        is_damaged = _is_damaged_condition(normalized.get('condition'))
        # 1. Al ingresar sano, evitar duplicar seriales que ya están activos en inventario
        if not is_damaged:
            for sku, req_serials in me_serials_in_doc.items():
                active_by_wh = live_serials.get(sku, {})
                duplicates = []
                for s in req_serials:
                    for wh_name, s_set in active_by_wh.items():
                        if s in s_set:
                            duplicates.append(f"{s} (ya en {wh_name})")
                            break
                if duplicates:
                    raise ConcurrencyConflictError(
                        f"No se puede registrar el ingreso: serial(es) ya activos en stock para '{sku}': {', '.join(duplicates)}."
                    )

        # 2. Al editar un ingreso existente, impedir retirar/dañar seriales ya vendidos en una Salida
        if existing_obj is not None and isinstance(existing_obj.data, dict):
            old_damaged = _is_damaged_condition(existing_obj.data.get('condition'))
            if not old_damaged:
                old_serials_by_sku: Dict[str, Set[str]] = {}
                for old_it in (existing_obj.data.get('items') or []):
                    if not isinstance(old_it, dict):
                        continue
                    o_sku = str(old_it.get('sku') or '').strip()
                    if str(catalog.get(o_sku.upper(), {}).get('category') or old_it.get('category') or '').strip() != 'ME':
                        continue
                    for s in (old_it.get('serials') or []):
                        sc = str(s).strip()
                        if sc:
                            old_serials_by_sku.setdefault(o_sku, set()).add(sc)

                removed_by_sku: Dict[str, Set[str]] = {}
                for o_sku, old_set in old_serials_by_sku.items():
                    new_set = set() if is_damaged else set(me_serials_in_doc.get(o_sku, []))
                    diff = old_set - new_set
                    if diff:
                        removed_by_sku[o_sku] = diff

                if removed_by_sku:
                    conflicts = _find_salidas_using_serials(removed_by_sku)
                    if conflicts:
                        raise ConcurrencyConflictError(
                            "No se puede retirar o marcar como dañado serial(es) ya despachados: "
                            + "; ".join(conflicts)
                            + ". Anule o edite primero la(s) salida(s) asociada(s)."
                        )

    elif resource_name == 'traslados':
        orig = str(normalized.get('originWarehouse') or '').strip()
        if orig:
            for sku, req_serials in me_serials_in_doc.items():
                avail_set = live_serials.get(sku, {}).get(orig, set())
                missing = [s for s in req_serials if s not in avail_set]
                if missing:
                    raise ConcurrencyConflictError(
                        f"No se puede trasladar desde '{orig}': serial(es) no disponibles para '{sku}': {', '.join(missing)}."
                    )

    elif resource_name == 'salidas' and existing_obj is not None:
        doc_wh = str(normalized.get('warehouse') or '').strip()
        for sku, req_serials in me_serials_in_doc.items():
            wh = doc_wh
            if not wh:
                for it in clean_items:
                    if it['sku'] == sku and it.get('warehouse'):
                        wh = str(it['warehouse']).strip()
                        break
            avail_set = live_serials.get(sku, {}).get(wh, set())
            missing = [s for s in req_serials if s not in avail_set]
            if missing:
                raise ConcurrencyConflictError(
                    f"No se puede actualizar la salida en '{wh}': serial(es) no disponibles para '{sku}': {', '.join(missing)}."
                )
        # Mantener campo ean coherente con los seriales ME editados
        me_all_serials = [
            s for it in clean_items if it.get('category') == 'ME' for s in (it.get('serials') or [])
        ]
        if me_all_serials:
            tm_barcodes = [
                str(catalog.get(it['sku'].upper(), {}).get('barcode') or '').strip()
                for it in clean_items
                if it.get('category') == 'T&M'
            ]
            combined = list(dict.fromkeys([*me_all_serials, *[b for b in tm_barcodes if b]]))
            normalized['ean'] = ', '.join(combined)

    return normalized


def _find_salidas_using_serials(serials_by_sku: Dict[str, Set[str]]) -> List[str]:
    conflicts: List[str] = []
    if not serials_by_sku:
        return conflicts
    for sal_id, sdata in Salida.objects.only('id', 'data').values_list('id', 'data'):
        if not isinstance(sdata, dict):
            continue
        for it in (sdata.get('items') or []):
            if not isinstance(it, dict):
                continue
            sku = str(it.get('sku') or '').strip()
            if sku not in serials_by_sku:
                continue
            used = [str(s).strip() for s in (it.get('serials') or []) if str(s).strip() in serials_by_sku[sku]]
            if used:
                conflicts.append(f"{sku} [{', '.join(used)}] en {sal_id}")
    return conflicts


def validate_inventory_document_deletion(resource_name: str, doc_id: str) -> None:
    """
    Impide eliminar un Ingreso cuyos seriales ME ya fueron despachados en una Salida activa,
    evitando dejar seriales huérfanos o stock negativo desincronizado.
    """
    if resource_name != 'ingresos':
        return
    ing_obj = Ingreso.objects.only('id', 'data').filter(id=doc_id).first()
    if not ing_obj or not isinstance(ing_obj.data, dict):
        return
    if _is_damaged_condition(ing_obj.data.get('condition')):
        return

    skus = {
        str(it.get('sku') or '').strip()
        for it in (ing_obj.data.get('items') or [])
        if isinstance(it, dict) and str(it.get('sku') or '').strip()
    }
    if not skus:
        return
    catalog = _load_products_catalog_by_sku(skus)
    serials_by_sku: Dict[str, Set[str]] = {}
    for it in (ing_obj.data.get('items') or []):
        if not isinstance(it, dict):
            continue
        sku = str(it.get('sku') or '').strip()
        if str(catalog.get(sku.upper(), {}).get('category') or it.get('category') or '').strip() != 'ME':
            continue
        for s in (it.get('serials') or []):
            sc = str(s).strip()
            if sc:
                serials_by_sku.setdefault(sku, set()).add(sc)

    if not serials_by_sku:
        return

    conflicts = _find_salidas_using_serials(serials_by_sku)
    if conflicts:
        raise ConcurrencyConflictError(
            f"No se puede eliminar el ingreso {doc_id} porque contiene serial(es) ya despachados: "
            + "; ".join(conflicts)
            + ". Anule primero la(s) salida(s) asociada(s)."
        )


def _validate_salida_payload_and_inventory(
    raw_salida: Dict[str, Any],
    require_factura_for_me: bool = False,
) -> Dict[str, Any]:
    if not isinstance(raw_salida, dict):
        raise BillingValidationError("Los datos de la salida deben ser un objeto JSON.")

    warehouse = str(raw_salida.get('warehouse') or '').strip()
    date_val = str(raw_salida.get('date') or '').strip()
    pve = str(raw_salida.get('pve') or '').strip()
    if not warehouse or not date_val:
        raise BillingValidationError("La fecha y la bodega de origen son obligatorias para procesar la salida.")

    raw_items = raw_salida.get('items')
    if not isinstance(raw_items, list) or len(raw_items) == 0:
        raise BillingValidationError("La salida debe contener al menos un producto.")

    # Validar número de venta/orden único si aplica (Mercado Libre / Falabella / Éxito)
    venta_num = str(raw_salida.get('ventaNum') or '').strip()
    if venta_num:
        if Salida.objects.filter(venta_num=venta_num).exists():
            raise ConcurrencyConflictError(
                f"El número de venta/orden '{venta_num}' ya fue registrado en otra salida."
            )

    prelim_skus = {
        str(it.get('sku') or '').strip()
        for it in raw_items
        if isinstance(it, dict) and str(it.get('sku') or '').strip()
    }
    catalog_by_sku = _load_products_catalog_by_sku(prelim_skus)

    requested_qty_by_sku_wh: Dict[Tuple[str, str], int] = {}
    requested_serials_by_sku_wh: Dict[Tuple[str, str], List[str]] = {}
    target_skus: Set[str] = set()
    normalized_items: List[Dict[str, Any]] = []

    for idx, item in enumerate(raw_items):
        if not isinstance(item, dict):
            raise BillingValidationError(f"El ítem de salida #{idx + 1} es inválido.")
        sku = str(item.get('sku') or '').strip()
        if not sku:
            raise BillingValidationError(f"El ítem de salida #{idx + 1} no tiene SKU.")
        try:
            qty = int(item.get('qty') or 0)
        except (TypeError, ValueError):
            qty = 0
        if qty < 1:
            raise BillingValidationError(f"La cantidad para el SKU '{sku}' debe ser mayor a 0.")

        db_prod = catalog_by_sku.get(sku.upper(), {})
        authoritative_cat = str(db_prod.get('category') or item.get('category') or '').strip()
        authoritative_name = str(item.get('name') or db_prod.get('name') or sku).strip()

        if require_factura_for_me and authoritative_cat in ('ME', 'Accesorios ME'):
            raise BillingValidationError(
                "Toda salida de productos ME o Accesorios ME desde Ventas debe emitir su Factura de Venta en la misma transacción."
            )

        item_wh = str(warehouse or item.get('warehouse') or '').strip()
        target_skus.add(sku)
        requested_qty_by_sku_wh[(sku, item_wh)] = requested_qty_by_sku_wh.get((sku, item_wh), 0) + qty

        item_serials = [str(s).strip() for s in (item.get('serials') or []) if str(s).strip()]
        if len(item_serials) != len(set(item_serials)):
            raise BillingValidationError(f"Hay seriales repetidos en el mismo ítem para el SKU '{sku}'.")

        if authoritative_cat == 'ME' and len(item_serials) != qty:
            raise BillingValidationError(
                f"Para el producto categoría ME '{sku}' debe seleccionar exactamente {qty} serial(es) únicos (recibidos: {len(item_serials)})."
            )

        if item_serials:
            bucket = requested_serials_by_sku_wh.setdefault((sku, item_wh), [])
            for s in item_serials:
                if s in bucket:
                    raise BillingValidationError(f"El serial '{s}' está duplicado dentro de la misma salida.")
                bucket.append(s)

        try:
            price = float(item.get('price') or 0)
        except (TypeError, ValueError):
            price = 0.0

        norm_item = dict(item)
        norm_item['sku'] = sku
        norm_item['name'] = authoritative_name
        norm_item['category'] = authoritative_cat
        norm_item['qty'] = qty
        norm_item['price'] = int(round(price)) if price == int(price) else price
        norm_item['warehouse'] = item_wh
        norm_item['serials'] = item_serials
        normalized_items.append(norm_item)

    live_stock, live_serials = _compute_live_stock_and_serials(
        target_skus,
        catalog_by_sku=catalog_by_sku,
    )

    for (sku, wh), req_qty in requested_qty_by_sku_wh.items():
        avail_qty = live_stock.get(sku, {}).get(wh, 0)
        if req_qty > avail_qty:
            raise ConcurrencyConflictError(
                f"Stock insuficiente en '{wh}' para '{sku}'. Disponible actual: {avail_qty} uds, solicitado: {req_qty} uds."
            )

    for (sku, wh), req_serials in requested_serials_by_sku_wh.items():
        avail_set = live_serials.get(sku, {}).get(wh, set())
        missing = [s for s in req_serials if s not in avail_set]
        if missing:
            raise ConcurrencyConflictError(
                f"Serial(es) no disponibles o ya despachados en '{wh}' para '{sku}': {', '.join(missing)}."
            )

    clean_salida = {
        'date': date_val,
        'warehouse': warehouse,
        'pve': pve,
        'items': normalized_items,
        'client': str(raw_salida.get('client') or '').strip(),
        'carrier': str(raw_salida.get('carrier') or '').strip(),
        'carrierGuide': raw_salida.get('carrierGuide') or '',
        'carrierGuideName': str(raw_salida.get('carrierGuideName') or '').strip(),
        'shippingCost': raw_salida.get('shippingCost') or 0,
        'seller': str(raw_salida.get('seller') or '').strip(),
        'channel': str(raw_salida.get('channel') or '').strip(),
        'mastershop': str(raw_salida.get('mastershop') or 'No').strip(),
        'facturaElectronica': str(raw_salida.get('facturaElectronica') or 'No').strip(),
        'ean': str(raw_salida.get('ean') or '').strip(),
        'notes': str(raw_salida.get('notes') or '').strip(),
        'ventaNum': venta_num,
    }
    return clean_salida


def create_factura_atomic(
    raw_payload: Dict[str, Any],
    active_user_email: str,
    request=None,
) -> Dict[str, Any]:
    """
    Crea atómicamente una Cotización, Pre-Factura o Factura De Venta independiente:
    - Valida idempotency_key para evitar duplicados por doble clic o reintentos.
    - Bloquea la secuencia del tipo de documento con SELECT ... FOR UPDATE.
    - Asigna un consecutivo único garantizado por restricciones UNIQUE en BD.
    """
    if not isinstance(raw_payload, dict):
        raise BillingValidationError("Payload inválido.")

    doc_input = raw_payload.get('document') if isinstance(raw_payload.get('document'), dict) else raw_payload
    idem_key = extract_and_validate_idempotency_key(raw_payload, request=request, required=True)
    canonical_type, clean_doc = _validate_and_normalize_factura_payload(doc_input, allow_me_with_salida=False)
    scope = 'facturacion:create'
    req_hash = compute_request_fingerprint(scope, clean_doc)
    user_norm = str(active_user_email or '').strip()

    last_err: Optional[Exception] = None
    for attempt in range(1, MAX_CONCURRENCY_RETRIES + 1):
        try:
            with transaction.atomic():
                replay = _check_existing_idempotency_record(idem_key, scope, user_norm, req_hash)
                if replay is not None:
                    return replay

                locked_seqs = _ensure_and_lock_sequences([canonical_type])
                replay_after_lock = _check_existing_idempotency_record(idem_key, scope, user_norm, req_hash)
                if replay_after_lock is not None:
                    return replay_after_lock

                allocated_id, allocated_num = _allocate_from_locked_sequence(locked_seqs[canonical_type])

                persisted_doc = dict(clean_doc)
                persisted_doc['id'] = allocated_id
                persisted_doc['createdBy'] = user_norm
                persisted_doc['createdAt'] = timezone.now().isoformat()

                Factura.objects.create(
                    id=allocated_id,
                    data=persisted_doc,
                    doc_type=canonical_type,
                    consecutive_number=allocated_num,
                    idempotency_key=idem_key,
                    salida_ref_id=None,
                    user_id=user_norm,
                )

                response_payload = {
                    'success': True,
                    'id': allocated_id,
                    'document': persisted_doc,
                    'idempotent_replay': False,
                }
                IdempotencyRecord.objects.create(
                    idempotency_key=idem_key,
                    scope=scope,
                    user_id=user_norm,
                    request_hash=req_hash,
                    resource_id=allocated_id,
                    secondary_resource_id=None,
                    response_payload=response_payload,
                )
                return response_payload

        except (IntegrityError, OperationalError) as exc:
            last_err = exc
            try:
                replay = _check_existing_idempotency_record(idem_key, scope, user_norm, req_hash)
                if replay is not None:
                    return replay
            except OperationalError:
                pass
            if attempt < MAX_CONCURRENCY_RETRIES:
                time.sleep(0.015 * attempt + random.uniform(0.002, 0.012))
                continue
            raise ConcurrencyConflictError(
                "No fue posible asignar el consecutivo tras múltiples intentos concurrentes. Intente nuevamente."
            ) from exc

    raise ConcurrencyConflictError("Conflicto de concurrencia al crear el documento.") from last_err


def create_salida_and_optional_factura_atomic(
    raw_payload: Dict[str, Any],
    active_user_email: str,
    request=None,
) -> Dict[str, Any]:
    """
    Procesa en UNA SOLA TRANSACCIÓN ATÓMICA:
    - El movimiento/descuento de inventario (`Salida`, validando stock real, seriales ME y # orden en BD).
    - Opcionalmente la `Factura De Venta` obligatoria asociada (ME / Accesorios ME), enlazando
      `salidaId` <-> `facturaId` sin posibilidad de que exista una sin la otra ni de duplicar descuentos.
    - Opcionalmente el despacho/archivo de una `Reserva` vinculada.
    """
    if not isinstance(raw_payload, dict):
        raise BillingValidationError("Payload inválido.")

    idem_key = extract_and_validate_idempotency_key(raw_payload, request=request, required=True)
    raw_salida = raw_payload.get('salida') if isinstance(raw_payload.get('salida'), dict) else raw_payload
    raw_factura = raw_payload.get('factura') if isinstance(raw_payload.get('factura'), dict) else None
    raw_reserva_update = raw_payload.get('reserva_update') if isinstance(raw_payload.get('reserva_update'), dict) else None

    raw_series = str(raw_payload.get('series') or 'SAL').strip().upper()
    if raw_series == 'SAL-XLS':
        salida_seq_key = 'Salida Excel'
        salida_series_code = 'SAL-XLS'
    else:
        salida_seq_key = 'Salida'
        salida_series_code = 'SAL'

    require_factura_for_me = (
        raw_factura is None
        and not raw_reserva_update
        and salida_series_code == 'SAL'
    )

    has_me_or_acc = any(
        isinstance(it, dict) and str(it.get('category') or '').strip() in ('ME', 'Accesorios ME')
        for it in (raw_salida.get('items') or [])
    )
    if has_me_or_acc and require_factura_for_me:
        raise BillingValidationError(
            "Toda salida de productos ME o Accesorios ME desde Ventas debe emitir su Factura de Venta en la misma transacción."
        )

    clean_factura: Optional[Dict[str, Any]] = None
    if raw_factura is not None:
        fac_input = dict(raw_factura)
        fac_input['docType'] = 'Factura De Venta'
        _, clean_factura = _validate_and_normalize_factura_payload(fac_input, allow_me_with_salida=True)

    scope = 'salidas:create_with_factura' if clean_factura is not None else f'salidas:create:{salida_series_code}'
    fingerprint_source = {
        'series': salida_series_code,
        'salida': raw_salida,
        'factura': clean_factura,
        'reserva_update': raw_reserva_update,
    }
    req_hash = compute_request_fingerprint(scope, fingerprint_source)
    user_norm = str(active_user_email or '').strip()

    # NOTA CRÍTICA DE CONCURRENCIA CRUZADA:
    # Cuando Salidas emite una Factura De Venta (ME / Accesorios ME), bloquea EXACTAMENTE
    # la misma fila DocumentSequence(doc_type='Factura De Venta') con SELECT ... FOR UPDATE
    # que usa el módulo Facturación, garantizando numeración FAC-xxxx unificada y sin colisiones.
    seq_keys = [salida_seq_key, 'Factura De Venta'] if clean_factura is not None else [salida_seq_key]

    last_err: Optional[Exception] = None
    for attempt in range(1, MAX_CONCURRENCY_RETRIES + 1):
        try:
            with transaction.atomic():
                replay = _check_existing_idempotency_record(idem_key, scope, user_norm, req_hash)
                if replay is not None:
                    return replay

                # 1. Bloquear secuencias en orden determinístico (serializa validación de stock y consecutivos)
                locked_seqs = _ensure_and_lock_sequences(seq_keys)

                replay_after_lock = _check_existing_idempotency_record(idem_key, scope, user_norm, req_hash)
                if replay_after_lock is not None:
                    return replay_after_lock

                # 2. Si proviene de una Reserva, bloquear la fila de Reserva y verificar que no haya sido despachada ya
                reserva_obj: Optional[Reserva] = None
                updated_reserva_data: Optional[Dict[str, Any]] = None
                if raw_reserva_update:
                    res_id = str(raw_reserva_update.get('id') or '').strip()
                    if not res_id:
                        raise BillingValidationError("Falta el ID de la reserva a despachar.")
                    reserva_obj = Reserva.objects.select_for_update().filter(id=res_id).first()
                    if reserva_obj is None or not isinstance(reserva_obj.data, dict):
                        raise BillingValidationError(f"La reserva '{res_id}' no existe.")
                    if reserva_obj.data.get('archived') is True:
                        raise ConcurrencyConflictError(
                            f"La reserva '{res_id}' ya fue despachada o archivada previamente."
                        )

                # 3. Validar stock disponible, categoría real en BD, seriales ME y unicidad de ventaNum bajo bloqueo transaccional
                clean_salida = _validate_salida_payload_and_inventory(
                    raw_salida,
                    require_factura_for_me=require_factura_for_me,
                )

                # 4. Asignar consecutivos únicos atómicos
                sal_id, sal_num = _allocate_from_locked_sequence(locked_seqs[salida_seq_key])
                now_iso = timezone.now().isoformat()

                persisted_salida = dict(clean_salida)
                persisted_salida['id'] = sal_id
                persisted_salida['createdBy'] = user_norm
                persisted_salida['createdAt'] = now_iso

                persisted_factura: Optional[Dict[str, Any]] = None
                fac_id: Optional[str] = None

                if clean_factura is not None:
                    fac_id, fac_num = _allocate_from_locked_sequence(locked_seqs['Factura De Venta'])
                    persisted_salida['facturaId'] = fac_id

                    persisted_factura = dict(clean_factura)
                    persisted_factura['id'] = fac_id
                    persisted_factura['salidaId'] = sal_id
                    persisted_factura['createdBy'] = user_norm
                    persisted_factura['createdAt'] = now_iso

                # 5. Persistir Salida (con preservación ligera de carrierGuide en respuesta si aplica, pero guardando completo en BD)
                Salida.objects.create(
                    id=sal_id,
                    data=persisted_salida,
                    series=salida_series_code,
                    consecutive_number=sal_num,
                    idempotency_key=idem_key,
                    venta_num=persisted_salida.get('ventaNum') or None,
                    user_id=user_norm,
                )

                if persisted_factura is not None and fac_id is not None:
                    Factura.objects.create(
                        id=fac_id,
                        data=persisted_factura,
                        doc_type='Factura De Venta',
                        consecutive_number=fac_num,
                        idempotency_key=idem_key,
                        salida_ref_id=sal_id,
                        user_id=user_norm,
                    )

                if reserva_obj is not None and raw_reserva_update is not None:
                    updated_reserva_data = dict(reserva_obj.data)
                    updated_reserva_data['archived'] = True
                    updated_reserva_data['shipDate'] = str(raw_reserva_update.get('shipDate') or persisted_salida['date'])
                    updated_reserva_data['shipEan'] = str(raw_reserva_update.get('shipEan') or persisted_salida.get('ean') or '')
                    updated_reserva_data['shipInvoice'] = str(raw_reserva_update.get('shipInvoice') or '')
                    updated_reserva_data['shipPayMethod'] = str(raw_reserva_update.get('shipPayMethod') or '')
                    updated_reserva_data['shipPayAmount'] = raw_reserva_update.get('shipPayAmount') or 0
                    updated_reserva_data['salidaId'] = sal_id
                    reserva_obj.data = updated_reserva_data
                    reserva_obj.save()

                # Evitar devolver un blob Base64 de 10 MB duplicado en idempotency_records
                salida_for_response = dict(persisted_salida)
                if salida_for_response.get('carrierGuide') and len(str(salida_for_response['carrierGuide'])) > 200:
                    salida_for_response['carrierGuide'] = '__LAZY_IMAGE__'

                reserva_for_response = None
                if updated_reserva_data is not None:
                    reserva_for_response = dict(updated_reserva_data)
                    if reserva_for_response.get('receipt') and len(str(reserva_for_response['receipt'])) > 200:
                        reserva_for_response['receipt'] = '__LAZY_IMAGE__'

                response_payload: Dict[str, Any] = {
                    'success': True,
                    'salida_id': sal_id,
                    'salida': salida_for_response,
                    'idempotent_replay': False,
                }
                if persisted_factura is not None and fac_id is not None:
                    response_payload['factura_id'] = fac_id
                    response_payload['factura'] = persisted_factura
                if reserva_for_response is not None:
                    response_payload['reserva'] = reserva_for_response

                IdempotencyRecord.objects.create(
                    idempotency_key=idem_key,
                    scope=scope,
                    user_id=user_norm,
                    request_hash=req_hash,
                    resource_id=sal_id,
                    secondary_resource_id=fac_id,
                    response_payload=response_payload,
                )
                return response_payload

        except (IntegrityError, OperationalError) as exc:
            last_err = exc
            try:
                replay = _check_existing_idempotency_record(idem_key, scope, user_norm, req_hash)
                if replay is not None:
                    return replay
            except OperationalError:
                pass
            if attempt < MAX_CONCURRENCY_RETRIES:
                time.sleep(0.015 * attempt + random.uniform(0.002, 0.012))
                continue
            raise ConcurrencyConflictError(
                "Conflicto de concurrencia al procesar la salida e inventario. Intente nuevamente."
            ) from exc

    raise ConcurrencyConflictError("Conflicto de concurrencia al registrar la salida.") from last_err
