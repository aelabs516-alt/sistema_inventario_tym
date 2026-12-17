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

import datetime
import hashlib
import json
import random
import re
import time
import unicodedata
from typing import Any, Dict, List, Optional, Set, Tuple

from django.db import IntegrityError, OperationalError, connection, transaction
from django.db.models import Max, Q
from django.utils import timezone

from .models import (
    FACTURA_TYPE_SPECS,
    SALIDA_SERIES_SPECS,
    AppUser,
    DocumentSequence,
    Factura,
    IdempotencyRecord,
    Ingreso,
    Product,
    Reserva,
    Salida,
    Traslado,
    Warehouse,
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
        norm_entry: Dict[str, Any] = {
            'rowType': row_type,
            'qty': qty,
            'desc': desc,
            'unitPrice': int(round(unit_price)) if unit_price == int(unit_price) else unit_price,
            'discount': int(round(discount)) if discount == int(discount) else discount,
        }
        if row_type != 'shipping':
            raw_item_sku = str(item.get('sku') or '').strip()
            if raw_item_sku:
                norm_entry['sku'] = raw_item_sku
            raw_item_serials = item.get('serials')
            if isinstance(raw_item_serials, list):
                clean_item_serials = list(dict.fromkeys(
                    str(s).strip() for s in raw_item_serials if str(s or '').strip()
                ))
                if clean_item_serials:
                    norm_entry['serials'] = clean_item_serials
        normalized_items.append(norm_entry)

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


def _normalize_inventory_date(raw_date: Any) -> str:
    """
    Normaliza fechas de documentos de inventario a formato canónico ISO YYYY-MM-DD,
    soportando YYYY-MM-DD, YYYY/MM/DD, DD/MM/YYYY, DD-MM-YYYY y seriales numéricos de Excel.
    """
    if raw_date is None or isinstance(raw_date, bool):
        return ''
    if isinstance(raw_date, (int, float)):
        num = int(raw_date)
        if 20000 <= num <= 90000:
            return (datetime.date(1899, 12, 30) + datetime.timedelta(days=num)).isoformat()
    text = str(raw_date).strip()
    if not text:
        return ''
    head = re.split(r'[T\s]', text, maxsplit=1)[0].strip()
    if re.fullmatch(r'\d{5}', head):
        num = int(head)
        if 20000 <= num <= 90000:
            return (datetime.date(1899, 12, 30) + datetime.timedelta(days=num)).isoformat()
    m_ymd = re.fullmatch(r'(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})', head)
    if m_ymd:
        y, mo, d = int(m_ymd.group(1)), int(m_ymd.group(2)), int(m_ymd.group(3))
        if 1 <= mo <= 12 and 1 <= d <= 31:
            return f"{y:04d}-{mo:02d}-{d:02d}"
    m_dmy = re.fullmatch(r'(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})', head)
    if m_dmy:
        p1, p2, y = int(m_dmy.group(1)), int(m_dmy.group(2)), int(m_dmy.group(3))
        if 1 <= p2 <= 12 and 1 <= p1 <= 31:
            return f"{y:04d}-{p2:02d}-{p1:02d}"
        if 1 <= p1 <= 12 and 1 <= p2 <= 31:
            return f"{y:04d}-{p1:02d}-{p2:02d}"
    return head[:10]


def _normalize_created_at_sort_key(raw_created: Any, fallback_dt: Any = None) -> str:
    """
    Convierte marcas de tiempo ISO (con 'Z' u offsets como +00:00 / -05:00) a una cadena
    UTC de ancho fijo YYYY-MM-DDTHH:MM:SS.ffffffZ para ordenamiento cronológico exacto.
    """
    candidate = str(raw_created or '').strip()
    if not candidate and fallback_dt is not None and hasattr(fallback_dt, 'isoformat'):
        candidate = fallback_dt.isoformat()
    if not candidate:
        return ''
    iso_norm = candidate[:-1] + '+00:00' if candidate.endswith(('Z', 'z')) else candidate
    try:
        dt = datetime.datetime.fromisoformat(iso_norm)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=datetime.timezone.utc)
        else:
            dt = dt.astimezone(datetime.timezone.utc)
        return dt.strftime('%Y-%m-%dT%H:%M:%S.%fZ')
    except ValueError:
        return candidate


def _extract_item_clean_serials(item: Dict[str, Any], deduplicate: bool = True) -> List[str]:
    """
    Extrae seriales limpios de un ítem soportando tanto listas JSON estándar como
    cadenas separadas por coma/salto de línea o el campo singular legado `serial`.
    """
    if not isinstance(item, dict):
        return []
    raw_serials = item.get('serials')
    extracted: List[str] = []
    if isinstance(raw_serials, (list, tuple, set)):
        for s in raw_serials:
            sc = str(s or '').strip()
            if sc:
                extracted.append(sc)
    elif isinstance(raw_serials, str) and raw_serials.strip():
        for part in re.split(r'[\n,;]+', raw_serials):
            sc = part.strip()
            if sc:
                extracted.append(sc)

    raw_single = item.get('serial')
    if raw_single is not None and str(raw_single).strip():
        sc_single = str(raw_single).strip()
        if not extracted or sc_single.upper() not in {x.upper() for x in extracted}:
            extracted.append(sc_single)

    if not deduplicate:
        return extracted

    out: List[str] = []
    seen_upper: Set[str] = set()
    for sc in extracted:
        su = sc.upper()
        if su not in seen_upper:
            seen_upper.add(su)
            out.append(sc)
    return out


def _inventory_event_sort_key(
    doc_id: str,
    data: Dict[str, Any],
    created_at: Any,
    kind_priority: int,
) -> Tuple[str, str, int, int, str]:
    date_str = _normalize_inventory_date(data.get('date'))
    created_iso = _normalize_created_at_sort_key(data.get('createdAt'), fallback_dt=created_at)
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
            entry = dict(d)
            if not str(entry.get('sku') or '').strip():
                entry['sku'] = str(pid or rec_sku).strip()
            catalog[rec_sku] = entry
    return catalog


def _load_canonical_warehouses_map() -> Dict[str, str]:
    wh_map: Dict[str, str] = {}
    for w_id, w_data in Warehouse.objects.only('id', 'data').values_list('id', 'data'):
        if isinstance(w_data, str) and w_data.strip():
            wh_name = w_data.strip()
        elif isinstance(w_data, dict) and str(w_data.get('name') or '').strip():
            wh_name = str(w_data.get('name')).strip()
        else:
            wh_name = str(w_id or '').strip()
        if wh_name and wh_name.lower() not in wh_map:
            wh_map[wh_name.lower()] = wh_name
    return wh_map


def _compute_live_stock_and_serials(
    target_skus: Optional[Set[str]] = None,
    exclude_doc: Optional[Tuple[str, str]] = None,
    catalog_by_sku: Optional[Dict[str, Dict[str, Any]]] = None,
    sync_me_stock_with_serials: bool = True,
) -> Tuple[Dict[str, Dict[str, int]], Dict[str, Dict[str, Set[str]]]]:
    """
    Calcula en tiempo real desde la BD el stock neto y seriales disponibles por (sku, bodega)
    mediante contabilidad por libro mayor de seriales y reproducción cronológica determinística:
    - Excluye ingresos con condición 'Dañado' tanto del stock como de los seriales vendibles.
    - Normaliza SKU, bodega, fechas (ISO/DD-MM-YYYY/Excel) y seriales de forma insensible a mayúsculas.
    - Registra débitos y créditos firmados por (sku, bodega, serial) para garantizar que toda Salida
      o Traslado descuente siempre el serial y artículo de la bodega de origen sin duplicarlo jamás
      en dos bodegas, incluso ante desfases de reloj cliente/servidor o movimientos con fecha retroactiva.
    - Para productos categoría ME, sincroniza el stock vendible con el conteo real de seriales
      disponibles en cada bodega.
    """
    normalized_targets = (
        {str(s).strip() for s in target_skus if str(s or '').strip()}
        if target_skus is not None
        else None
    )
    normalized_targets_upper = (
        {s.upper() for s in normalized_targets}
        if normalized_targets is not None
        else None
    )

    catalog = catalog_by_sku if catalog_by_sku is not None else _load_products_catalog_by_sku(normalized_targets)
    canonical_sku_by_upper: Dict[str, str] = {}
    if normalized_targets:
        for t_sku in normalized_targets:
            canonical_sku_by_upper[t_sku.upper()] = t_sku
    for u_sku, pdata in catalog.items():
        c_sku = str(pdata.get('sku') or u_sku).strip()
        if c_sku and u_sku not in canonical_sku_by_upper:
            canonical_sku_by_upper[u_sku] = c_sku

    canonical_wh_by_lower = _load_canonical_warehouses_map()

    def resolve_sku(raw_sku: Any) -> str:
        clean = str(raw_sku or '').strip()
        if not clean:
            return ''
        u = clean.upper()
        if u not in canonical_sku_by_upper:
            canonical_sku_by_upper[u] = clean
        return canonical_sku_by_upper[u]

    def resolve_wh(raw_wh: Any) -> str:
        clean = str(raw_wh or '').strip()
        if not clean:
            return ''
        low = clean.lower()
        if low not in canonical_wh_by_lower:
            canonical_wh_by_lower[low] = clean
        return canonical_wh_by_lower[low]

    initial_skus = {resolve_sku(s) for s in (normalized_targets or set()) if resolve_sku(s)}
    stock: Dict[str, Dict[str, int]] = {sku: {} for sku in initial_skus}
    serials: Dict[str, Dict[str, Set[str]]] = {sku: {} for sku in initial_skus}
    serial_balances: Dict[str, Dict[str, Dict[str, int]]] = {sku: {} for sku in initial_skus}
    serial_display: Dict[str, Dict[str, str]] = {sku: {} for sku in initial_skus}

    def ensure_bucket(sku: str, wh: str):
        if sku not in stock:
            stock[sku] = {}
        if wh not in stock[sku]:
            stock[sku][wh] = 0
        if sku not in serials:
            serials[sku] = {}
        if wh not in serials[sku]:
            serials[sku][wh] = set()
        if sku not in serial_balances:
            serial_balances[sku] = {}
        if wh not in serial_balances[sku]:
            serial_balances[sku][wh] = {}
        if sku not in serial_display:
            serial_display[sku] = {}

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

    seen_skus: Set[str] = set(initial_skus)

    for _, kind, d in events:
        if kind == 'ingresos':
            wh = resolve_wh(d.get('warehouse'))
            if not wh or _is_damaged_condition(d.get('condition')):
                continue
            for item in (d.get('items') or []):
                if not isinstance(item, dict):
                    continue
                raw_sku = str(item.get('sku') or '').strip()
                if not raw_sku or (normalized_targets_upper is not None and raw_sku.upper() not in normalized_targets_upper):
                    continue
                sku = resolve_sku(raw_sku)
                seen_skus.add(sku)
                ensure_bucket(sku, wh)
                stock[sku][wh] += int(item.get('qty') or 0)
                for s_clean in _extract_item_clean_serials(item, deduplicate=True):
                    s_key = s_clean.upper()
                    serial_display[sku][s_key] = s_clean
                    global_bal = sum(w_map.get(s_key, 0) for w_map in serial_balances[sku].values())
                    if global_bal < 1:
                        serial_balances[sku][wh][s_key] = serial_balances[sku][wh].get(s_key, 0) + 1

        elif kind == 'traslados':
            orig = resolve_wh(d.get('originWarehouse'))
            dest = resolve_wh(d.get('destWarehouse'))
            for item in (d.get('items') or []):
                if not isinstance(item, dict):
                    continue
                raw_sku = str(item.get('sku') or '').strip()
                if not raw_sku or (normalized_targets_upper is not None and raw_sku.upper() not in normalized_targets_upper):
                    continue
                sku = resolve_sku(raw_sku)
                seen_skus.add(sku)
                qty = int(item.get('qty') or 0)
                item_serials = _extract_item_clean_serials(item, deduplicate=True)
                if orig:
                    ensure_bucket(sku, orig)
                    stock[sku][orig] -= qty
                    for s_clean in item_serials:
                        s_key = s_clean.upper()
                        serial_display[sku].setdefault(s_key, s_clean)
                        serial_balances[sku][orig][s_key] = serial_balances[sku][orig].get(s_key, 0) - 1
                if dest:
                    ensure_bucket(sku, dest)
                    stock[sku][dest] += qty
                    for s_clean in item_serials:
                        s_key = s_clean.upper()
                        serial_display[sku][s_key] = s_clean
                        serial_balances[sku][dest][s_key] = serial_balances[sku][dest].get(s_key, 0) + 1

        elif kind == 'salidas':
            doc_wh = resolve_wh(d.get('warehouse'))
            for item in (d.get('items') or []):
                if not isinstance(item, dict):
                    continue
                raw_sku = str(item.get('sku') or '').strip()
                if not raw_sku or (normalized_targets_upper is not None and raw_sku.upper() not in normalized_targets_upper):
                    continue
                wh = resolve_wh(item.get('warehouse') or doc_wh)
                if not wh:
                    continue
                sku = resolve_sku(raw_sku)
                seen_skus.add(sku)
                ensure_bucket(sku, wh)
                stock[sku][wh] -= int(item.get('qty') or 0)
                for s_clean in _extract_item_clean_serials(item, deduplicate=True):
                    s_key = s_clean.upper()
                    serial_display[sku].setdefault(s_key, s_clean)
                    serial_balances[sku][wh][s_key] = serial_balances[sku][wh].get(s_key, 0) - 1

    for sku, wh_bal_map in serial_balances.items():
        disp_map = serial_display.get(sku, {})
        for wh, s_map in wh_bal_map.items():
            ensure_bucket(sku, wh)
            serials[sku][wh] = {disp_map.get(s_key, s_key) for s_key, bal in s_map.items() if bal > 0}

    if sync_me_stock_with_serials and seen_skus:
        for sku in seen_skus:
            prod = catalog.get(sku.upper(), {})
            if str(prod.get('category') or '').strip() == 'ME':
                all_whs = set(stock.get(sku, {}).keys()) | set(serials.get(sku, {}).keys())
                for wh in all_whs:
                    ensure_bucket(sku, wh)
                    stock[sku][wh] = len(serials[sku][wh])

    return stock, serials


def _lookup_case_insensitive_wh_bucket(wh_dict: Dict[str, Any], target_wh: str, default: Any):
    if target_wh in wh_dict:
        return wh_dict[target_wh]
    target_low = target_wh.strip().lower()
    for k, v in wh_dict.items():
        if k.strip().lower() == target_low:
            return v
    return default


def _lookup_case_insensitive_sku_map(sku_dict: Dict[str, Dict[str, Any]], target_sku: str) -> Dict[str, Any]:
    if target_sku in sku_dict:
        return sku_dict[target_sku]
    target_up = target_sku.strip().upper()
    for k, v in sku_dict.items():
        if k.strip().upper() == target_up:
            return v
    return {}


def validate_inventory_document_mutation(
    resource_name: str,
    doc_id: str,
    data: Dict[str, Any],
    existing_obj: Optional[Any] = None,
    force_server_created_at: bool = False,
) -> Dict[str, Any]:
    """
    Normaliza y valida consistencia de stock y seriales ME en mutaciones directas (POST/PUT)
    sobre ingresos, traslados y salidas para impedir que vuelvan a desfasarse qty y serials.
    """
    if resource_name not in ('ingresos', 'traslados', 'salidas') or not isinstance(data, dict):
        return data

    normalized = dict(data)
    canonical_wh_map = _load_canonical_warehouses_map()
    for wh_key in ('warehouse', 'originWarehouse', 'destWarehouse'):
        if wh_key in normalized and isinstance(normalized[wh_key], str):
            clean_wh_val = normalized[wh_key].strip()
            normalized[wh_key] = canonical_wh_map.get(clean_wh_val.lower(), clean_wh_val) if clean_wh_val else ''

    if 'date' in normalized and normalized.get('date') is not None:
        norm_date = _normalize_inventory_date(normalized.get('date'))
        if norm_date:
            normalized['date'] = norm_date

    if existing_obj is None and resource_name in ('ingresos', 'traslados', 'salidas'):
        if force_server_created_at or not normalized.get('createdAt'):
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
    me_serials_by_sku_wh: Dict[Tuple[str, str], List[str]] = {}
    me_qty_by_sku: Dict[str, int] = {}

    for idx, it in enumerate(raw_items):
        if not isinstance(it, dict):
            raise BillingValidationError(f"El ítem #{idx + 1} del documento {doc_id} es inválido.")
        raw_sku = str(it.get('sku') or '').strip()
        if not raw_sku:
            raise BillingValidationError(f"El ítem #{idx + 1} del documento {doc_id} no tiene SKU.")
        try:
            qty = int(it.get('qty') or 0)
        except (TypeError, ValueError):
            qty = 0
        if qty < 1:
            raise BillingValidationError(f"La cantidad para el SKU '{raw_sku}' debe ser mayor a 0.")

        prod = catalog.get(raw_sku.upper(), {})
        sku = str(prod.get('sku') or raw_sku).strip()
        target_skus.add(sku)
        authoritative_cat = str(prod.get('category') or it.get('category') or '').strip()
        raw_serials = _extract_item_clean_serials(it, deduplicate=False)

        if len({s.upper() for s in raw_serials}) != len(raw_serials):
            raise BillingValidationError(f"Hay seriales repetidos en el ítem '{sku}' del documento {doc_id}.")

        clean_it_wh = ''
        if isinstance(it.get('warehouse'), str) and it.get('warehouse').strip():
            raw_it_wh = it['warehouse'].strip()
            clean_it_wh = canonical_wh_map.get(raw_it_wh.lower(), raw_it_wh)

        if authoritative_cat == 'ME':
            if len(raw_serials) != qty:
                raise BillingValidationError(
                    f"El producto categoría ME '{sku}' requiere exactamente {qty} serial(es) únicos "
                    f"(recibidos: {len(raw_serials)}). Ajuste los seriales antes de guardar."
                )
            bucket = me_serials_in_doc.setdefault(sku, [])
            existing_uppers = {x.upper() for x in bucket}
            for s in raw_serials:
                if s.upper() in existing_uppers:
                    raise BillingValidationError(
                        f"El serial '{s}' está duplicado dentro del mismo documento {doc_id} para '{sku}'."
                    )
                existing_uppers.add(s.upper())
                bucket.append(s)

            eff_wh = clean_it_wh or str(normalized.get('warehouse') or '').strip()
            wh_bucket = me_serials_by_sku_wh.setdefault((sku, eff_wh), [])
            wh_bucket.extend(raw_serials)
            me_qty_by_sku[sku] = me_qty_by_sku.get(sku, 0) + qty

        clean_it = dict(it)
        clean_it['sku'] = sku
        clean_it['qty'] = qty
        if authoritative_cat:
            clean_it['category'] = authoritative_cat
        if 'warehouse' in clean_it:
            clean_it['warehouse'] = clean_it_wh
        clean_it['serials'] = raw_serials
        clean_items.append(clean_it)

    normalized['items'] = clean_items

    if resource_name == 'traslados':
        orig = str(normalized.get('originWarehouse') or '').strip()
        dest = str(normalized.get('destWarehouse') or '').strip()
        if orig and dest and orig.lower() == dest.lower():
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
                active_by_wh = _lookup_case_insensitive_sku_map(live_serials, sku)
                duplicates = []
                for s in req_serials:
                    s_up = s.upper()
                    for wh_name, s_set in active_by_wh.items():
                        if any(av.upper() == s_up for av in s_set):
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
                    o_raw_sku = str(old_it.get('sku') or '').strip()
                    o_prod = catalog.get(o_raw_sku.upper(), {})
                    o_sku = str(o_prod.get('sku') or o_raw_sku).strip()
                    if str(o_prod.get('category') or old_it.get('category') or '').strip() != 'ME':
                        continue
                    for sc in _extract_item_clean_serials(old_it, deduplicate=True):
                        old_serials_by_sku.setdefault(o_sku, set()).add(sc)

                removed_by_sku: Dict[str, Set[str]] = {}
                for o_sku, old_set in old_serials_by_sku.items():
                    new_uppers = set() if is_damaged else {x.upper() for x in me_serials_in_doc.get(o_sku, [])}
                    diff = {old_s for old_s in old_set if old_s.upper() not in new_uppers}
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
            canonical_serial_map_by_sku: Dict[str, Dict[str, str]] = {}
            for sku, req_serials in me_serials_in_doc.items():
                sku_wh_map = _lookup_case_insensitive_sku_map(live_serials, sku)
                avail_set = _lookup_case_insensitive_wh_bucket(sku_wh_map, orig, set())
                avail_by_upper = {av.upper(): av for av in avail_set}
                missing = [s for s in req_serials if s.upper() not in avail_by_upper]
                if missing:
                    raise ConcurrencyConflictError(
                        f"No se puede trasladar desde '{orig}': serial(es) no disponibles para '{sku}': {', '.join(missing)}."
                    )
                canonical_serial_map_by_sku[sku.upper()] = avail_by_upper

            for clean_it in clean_items:
                c_map = canonical_serial_map_by_sku.get(clean_it['sku'].upper())
                if c_map and clean_it.get('serials'):
                    clean_it['serials'] = [c_map.get(s.upper(), s) for s in clean_it['serials']]

    elif resource_name == 'salidas' and existing_obj is not None:
        canonical_serial_map_by_sku_wh: Dict[Tuple[str, str], Dict[str, str]] = {}
        for (sku, wh), req_serials in me_serials_by_sku_wh.items():
            sku_wh_map = _lookup_case_insensitive_sku_map(live_serials, sku)
            avail_set = _lookup_case_insensitive_wh_bucket(sku_wh_map, wh, set())
            avail_by_upper = {av.upper(): av for av in avail_set}
            missing = [s for s in req_serials if s.upper() not in avail_by_upper]
            if missing:
                raise ConcurrencyConflictError(
                    f"No se puede actualizar la salida en '{wh}': serial(es) no disponibles para '{sku}': {', '.join(missing)}."
                )
            canonical_serial_map_by_sku_wh[(sku.upper(), wh.lower())] = avail_by_upper

        doc_wh = str(normalized.get('warehouse') or '').strip()
        for clean_it in clean_items:
            eff_wh = str(clean_it.get('warehouse') or doc_wh or '').strip()
            c_map = canonical_serial_map_by_sku_wh.get((clean_it['sku'].upper(), eff_wh.lower()))
            if c_map and clean_it.get('serials'):
                clean_it['serials'] = [c_map.get(s.upper(), s) for s in clean_it['serials']]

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
    target_uppers_by_sku_upper: Dict[str, Set[str]] = {
        k.strip().upper(): {s.strip().upper() for s in v if str(s or '').strip()}
        for k, v in serials_by_sku.items()
        if k.strip()
    }
    for sal_id, sdata in Salida.objects.only('id', 'data').values_list('id', 'data'):
        if not isinstance(sdata, dict):
            continue
        for it in (sdata.get('items') or []):
            if not isinstance(it, dict):
                continue
            sku = str(it.get('sku') or '').strip()
            sku_up = sku.upper()
            if sku_up not in target_uppers_by_sku_upper:
                continue
            used = [
                sc for sc in _extract_item_clean_serials(it, deduplicate=True)
                if sc.upper() in target_uppers_by_sku_upper[sku_up]
            ]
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
        for sc in _extract_item_clean_serials(it, deduplicate=True):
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

    canonical_wh_map = _load_canonical_warehouses_map()
    raw_warehouse = str(raw_salida.get('warehouse') or '').strip()
    warehouse = canonical_wh_map.get(raw_warehouse.lower(), raw_warehouse) if raw_warehouse else ''
    date_val = _normalize_inventory_date(raw_salida.get('date'))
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
        raw_sku = str(item.get('sku') or '').strip()
        if not raw_sku:
            raise BillingValidationError(f"El ítem de salida #{idx + 1} no tiene SKU.")
        try:
            qty = int(item.get('qty') or 0)
        except (TypeError, ValueError):
            qty = 0
        if qty < 1:
            raise BillingValidationError(f"La cantidad para el SKU '{raw_sku}' debe ser mayor a 0.")

        db_prod = catalog_by_sku.get(raw_sku.upper(), {})
        sku = str(db_prod.get('sku') or raw_sku).strip()
        authoritative_cat = str(db_prod.get('category') or item.get('category') or '').strip()
        authoritative_name = str(item.get('name') or db_prod.get('name') or sku).strip()

        if require_factura_for_me and authoritative_cat in ('ME', 'Accesorios ME'):
            raise BillingValidationError(
                "Toda salida de productos ME o Accesorios ME desde Ventas debe emitir su Factura de Venta en la misma transacción."
            )

        raw_item_wh = str(item.get('warehouse') or warehouse or '').strip()
        item_wh = canonical_wh_map.get(raw_item_wh.lower(), raw_item_wh) if raw_item_wh else warehouse
        target_skus.add(sku)
        requested_qty_by_sku_wh[(sku, item_wh)] = requested_qty_by_sku_wh.get((sku, item_wh), 0) + qty

        item_serials = _extract_item_clean_serials(item, deduplicate=False)
        if len({s.upper() for s in item_serials}) != len(item_serials):
            raise BillingValidationError(f"Hay seriales repetidos en el mismo ítem para el SKU '{sku}'.")

        if authoritative_cat == 'ME' and len(item_serials) != qty:
            raise BillingValidationError(
                f"Para el producto categoría ME '{sku}' debe seleccionar exactamente {qty} serial(es) únicos (recibidos: {len(item_serials)})."
            )

        if item_serials:
            bucket = requested_serials_by_sku_wh.setdefault((sku, item_wh), [])
            bucket_uppers = {x.upper() for x in bucket}
            for s in item_serials:
                if s.upper() in bucket_uppers:
                    raise BillingValidationError(f"El serial '{s}' está duplicado dentro de la misma salida.")
                bucket_uppers.add(s.upper())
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
        sku_stock_map = _lookup_case_insensitive_sku_map(live_stock, sku)
        avail_qty = _lookup_case_insensitive_wh_bucket(sku_stock_map, wh, 0)
        if req_qty > avail_qty:
            raise ConcurrencyConflictError(
                f"Stock insuficiente en '{wh}' para '{sku}'. Disponible actual: {avail_qty} uds, solicitado: {req_qty} uds."
            )

    canonical_serials_by_sku_wh: Dict[Tuple[str, str], Dict[str, str]] = {}
    for (sku, wh), req_serials in requested_serials_by_sku_wh.items():
        sku_serial_map = _lookup_case_insensitive_sku_map(live_serials, sku)
        avail_set = _lookup_case_insensitive_wh_bucket(sku_serial_map, wh, set())
        avail_by_upper = {av.upper(): av for av in avail_set}
        missing = [s for s in req_serials if s.upper() not in avail_by_upper]
        if missing:
            raise ConcurrencyConflictError(
                f"Serial(es) no disponibles o ya despachados en '{wh}' para '{sku}': {', '.join(missing)}."
            )
        canonical_serials_by_sku_wh[(sku.upper(), wh.lower())] = avail_by_upper

    for norm_item in normalized_items:
        c_map = canonical_serials_by_sku_wh.get((norm_item['sku'].upper(), norm_item['warehouse'].lower()))
        if c_map and norm_item.get('serials'):
            norm_item['serials'] = [c_map.get(s.upper(), s) for s in norm_item['serials']]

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


def sync_linked_factura_serials_from_salida(salida_id: str, salida_data: Dict[str, Any]) -> None:
    """
    Si una Salida vinculada a una Factura De Venta actualiza sus seriales ME
    por edición administrativa, sincroniza los seriales almacenados en los ítems
    de la Factura vinculada para mantener paridad documental.
    """
    clean_sal_id = str(salida_id or '').strip()
    if not clean_sal_id or not isinstance(salida_data, dict):
        return

    fac_ref = str(salida_data.get('facturaId') or '').strip()
    q_filter = Q(salida_ref_id=clean_sal_id)
    if fac_ref:
        q_filter = q_filter | Q(id=fac_ref)

    linked_fac = Factura.objects.filter(q_filter).first()
    if linked_fac is None or not isinstance(linked_fac.data, dict):
        return

    serials_by_sku: Dict[str, List[str]] = {}
    for s_it in (salida_data.get('items') or []):
        if not isinstance(s_it, dict):
            continue
        sku_u = str(s_it.get('sku') or '').strip().upper()
        if not sku_u:
            continue
        clean_s = [str(s).strip() for s in (s_it.get('serials') or []) if str(s or '').strip()]
        serials_by_sku.setdefault(sku_u, []).extend(s for s in clean_s if s not in serials_by_sku.get(sku_u, []))

    fdata = dict(linked_fac.data)
    changed = False
    f_items = fdata.get('items')
    if isinstance(f_items, list):
        new_f_items = []
        for f_it in f_items:
            if not isinstance(f_it, dict):
                new_f_items.append(f_it)
                continue
            f_it_copy = dict(f_it)
            f_sku_u = str(f_it_copy.get('sku') or '').strip().upper()
            if f_sku_u and f_sku_u in serials_by_sku:
                updated_ser = serials_by_sku[f_sku_u]
                if f_it_copy.get('serials') != updated_ser:
                    if updated_ser:
                        f_it_copy['serials'] = updated_ser
                    elif 'serials' in f_it_copy:
                        del f_it_copy['serials']
                    changed = True
            new_f_items.append(f_it_copy)
        if changed:
            fdata['items'] = new_f_items

    if changed:
        linked_fac.data = fdata
        linked_fac.save()


_DOCS_STRUCTURED_CLIENT_RE = re.compile(
    r'^Nombre:\s*(.*?)\s*\|\s*(?:C[ée]dula|NIT(?:\s*/\s*C\.?C\.?)?):\s*(.*?)\s*\|\s*(?:Contacto|Tel[ée]fono):\s*(.*)$',
    re.IGNORECASE,
)
_DOCS_OBS_SERIALS_RE = re.compile(
    r'SERIAL(?:ES)?(?:\s*/\s*EAN)?\s*:\s*([^\r\n]+)',
    re.IGNORECASE,
)

_CANONICAL_SEARCH_DOC_TYPES = {
    'todos': 'Todos',
    'ingreso': 'Ingreso',
    'ingresos': 'Ingreso',
    'salida': 'Salida',
    'salidas': 'Salida',
    'traslado': 'Traslado',
    'traslados': 'Traslado',
    'reserva': 'Reserva',
    'reservas': 'Reserva',
    'rotulo': 'Rótulo',
    'rótulo': 'Rótulo',
    'rotulos': 'Rótulo',
    'rótulos': 'Rótulo',
    'facturacion': 'Facturación',
    'facturación': 'Facturación',
}


def _normalize_docs_search_text(val: Any) -> str:
    raw = str(val or '')
    decomposed = unicodedata.normalize('NFD', raw)
    no_accents = ''.join(ch for ch in decomposed if unicodedata.category(ch) != 'Mn')
    return re.sub(r'\s+', ' ', no_accents).strip().lower()


def _compact_docs_code(val: Any) -> str:
    return re.sub(r'[\s.\-()+]', '', _normalize_docs_search_text(val))


def _escape_ilike_literal(val: str) -> str:
    return (
        val.replace('\\', '\\\\')
        .replace('%', r'\%')
        .replace('_', r'\_')
    )


def _normalize_doc_type_filter(raw_type: Optional[str]) -> str:
    clean = str(raw_type or '').strip().lower()
    if not clean:
        return 'Todos'
    return _CANONICAL_SEARCH_DOC_TYPES.get(clean, 'Todos')


def _build_pg_documents_search_sql(
    *,
    doc_type: str = 'Todos',
    product_or_serial_q: str = '',
    identity_q: str = '',
    pves: Optional[List[str]] = None,
    date_from: str = '',
    date_to: str = '',
) -> Tuple[str, List[Any]]:
    """
    Construye la consulta SQL parametrizada para PostgreSQL sobre el historial
    unificado de Documentos Creados:
    - Deduplica encabezados con DISTINCT ON (doc_kind, doc_id).
    - Evalúa coincidencias de ítems y seriales mediante subconsultas EXISTS (...)
      para evitar filas duplicadas cuando un documento contiene múltiples ítems o seriales.
    - Agrupa estrictamente entre paréntesis AND ( (nombre ILIKE ...) OR (serial ILIKE ...) )
      para no alterar ni anular los demás filtros AND (tipo, fechas, PVE, folio/cliente).
    """
    canonical_type = _normalize_doc_type_filter(doc_type)
    prod_norm = _normalize_docs_search_text(product_or_serial_q)
    prod_raw_trim = str(product_or_serial_q or '').strip()
    ident_norm = _normalize_docs_search_text(identity_q)
    ident_compact = _compact_docs_code(identity_q)

    sql = """
        WITH raw_docs AS (
            SELECT
                'Ingreso'::text AS doc_kind,
                COALESCE(NULLIF(btrim(data->>'id'), ''), btrim(id)) AS doc_id,
                COALESCE(btrim(data->>'date'), '') AS doc_date,
                COALESCE(btrim(data->>'pve'), '') AS pve,
                ''::text AS salida_ref,
                data AS payload
            FROM ingresos
            UNION ALL
            SELECT
                'Salida'::text AS doc_kind,
                COALESCE(NULLIF(btrim(data->>'id'), ''), btrim(id)) AS doc_id,
                COALESCE(btrim(data->>'date'), '') AS doc_date,
                COALESCE(btrim(data->>'pve'), '') AS pve,
                ''::text AS salida_ref,
                CASE
                    WHEN jsonb_typeof(data) = 'object' AND length(data->>'carrierGuide') > 200
                        THEN jsonb_set(data, '{carrierGuide}', '"__LAZY_IMAGE__"'::jsonb)
                    ELSE data
                END AS payload
            FROM salidas
            UNION ALL
            SELECT
                'Traslado'::text AS doc_kind,
                COALESCE(NULLIF(btrim(data->>'id'), ''), btrim(id)) AS doc_id,
                COALESCE(btrim(data->>'date'), '') AS doc_date,
                COALESCE(btrim(data->>'pve'), '') AS pve,
                ''::text AS salida_ref,
                data AS payload
            FROM traslados
            UNION ALL
            SELECT
                'Reserva'::text AS doc_kind,
                COALESCE(NULLIF(btrim(data->>'id'), ''), btrim(id)) AS doc_id,
                COALESCE(NULLIF(btrim(data->>'shipDate'), ''), btrim(data->>'date'), '') AS doc_date,
                COALESCE(btrim(data->>'pve'), '') AS pve,
                COALESCE(btrim(data->>'salidaId'), '') AS salida_ref,
                CASE
                    WHEN jsonb_typeof(data) = 'object' AND length(data->>'receipt') > 200
                        THEN jsonb_set(data, '{receipt}', '"__LAZY_IMAGE__"'::jsonb)
                    ELSE data
                END AS payload
            FROM reservas
            WHERE jsonb_typeof(data) = 'object'
              AND COALESCE(lower(btrim(data->>'archived')), 'false') = 'true'
            UNION ALL
            SELECT
                'Rótulo'::text AS doc_kind,
                COALESCE(btrim(rot->>'id'), '') AS doc_id,
                COALESCE(btrim(rot->>'date'), '') AS doc_date,
                COALESCE(btrim(rot->>'pve'), '') AS pve,
                ''::text AS salida_ref,
                rot AS payload
            FROM app_users u
            CROSS JOIN LATERAL jsonb_array_elements(
                CASE
                    WHEN jsonb_typeof(u.data) = 'object' AND jsonb_typeof(u.data->'rotulos') = 'array'
                        THEN u.data->'rotulos'
                    ELSE '[]'::jsonb
                END
            ) AS rot
            WHERE u.id = 'SYSTEM_METADATA'
            UNION ALL
            SELECT
                'Facturación'::text AS doc_kind,
                COALESCE(NULLIF(btrim(data->>'id'), ''), btrim(id)) AS doc_id,
                COALESCE(btrim(data->>'date'), '') AS doc_date,
                COALESCE(btrim(data->>'pve'), '') AS pve,
                COALESCE(NULLIF(btrim(salida_ref_id), ''), btrim(data->>'salidaId'), '') AS salida_ref,
                data AS payload
            FROM facturas
        ),
        dedup_docs AS (
            SELECT DISTINCT ON (doc_kind, upper(doc_id))
                doc_kind, doc_id, doc_date, pve, salida_ref, payload
            FROM raw_docs
            WHERE doc_id <> ''
            ORDER BY doc_kind, upper(doc_id)
        )
        SELECT d.doc_kind, d.doc_id, d.doc_date, d.payload
        FROM dedup_docs d
        WHERE 1=1
    """
    params: List[Any] = []

    if canonical_type != 'Todos':
        sql += "\n          AND d.doc_kind = %s"
        params.append(canonical_type)

    clean_from = str(date_from or '').strip()
    if clean_from:
        sql += "\n          AND d.doc_date >= %s"
        params.append(clean_from)

    clean_to = str(date_to or '').strip()
    if clean_to:
        sql += "\n          AND d.doc_date <= %s"
        params.append(clean_to)

    if pves is not None:
        norm_pves = [str(pv).strip().lower() for pv in pves if str(pv or '').strip()]
        if not norm_pves:
            sql += "\n          AND FALSE"
        else:
            sql += "\n          AND lower(btrim(d.pve)) = ANY(%s)"
            params.append(norm_pves)

    if ident_norm:
        ident_like = f"%{_escape_ilike_literal(ident_norm)}%"
        ident_compact_like = f"%{_escape_ilike_literal(ident_compact)}%" if ident_compact else ident_like
        sql += """
          AND (
              translate(lower(d.doc_id), 'áéíóúäëïöüàèìòùñ', 'aeiouaeiouaeioun') ILIKE %s ESCAPE '\\'
              OR regexp_replace(translate(lower(d.doc_id), 'áéíóúäëïöüàèìòùñ', 'aeiouaeiouaeioun'), '[\\s.\\-()+]', '', 'g') ILIKE %s ESCAPE '\\'
              OR translate(lower(COALESCE(d.payload->>'nit', '')), 'áéíóúäëïöüàèìòùñ', 'aeiouaeiouaeioun') ILIKE %s ESCAPE '\\'
              OR regexp_replace(lower(COALESCE(d.payload->>'nit', '')), '[\\s.\\-()+]', '', 'g') ILIKE %s ESCAPE '\\'
              OR regexp_replace(lower(COALESCE(d.payload->>'idCard', '')), '[\\s.\\-()+]', '', 'g') ILIKE %s ESCAPE '\\'
              OR regexp_replace(lower(COALESCE(d.payload->>'cc', '')), '[\\s.\\-()+]', '', 'g') ILIKE %s ESCAPE '\\'
              OR regexp_replace(lower(COALESCE(d.payload->>'telefono', '')), '[\\s.\\-()+]', '', 'g') ILIKE %s ESCAPE '\\'
              OR regexp_replace(lower(COALESCE(d.payload->>'phone', '')), '[\\s.\\-()+]', '', 'g') ILIKE %s ESCAPE '\\'
              OR translate(lower(COALESCE(d.payload->>'client', '')), 'áéíóúäëïöüàèìòùñ', 'aeiouaeiouaeioun') ILIKE %s ESCAPE '\\'
              OR (COALESCE(d.payload->>'client', '') ~* '^Nombre:.*\\|' AND regexp_replace(lower(COALESCE(d.payload->>'client', '')), '[\\s.\\-()+]', '', 'g') ILIKE %s ESCAPE '\\')
              OR translate(lower(COALESCE(d.payload->>'name', '')), 'áéíóúäëïöüàèìòùñ', 'aeiouaeiouaeioun') ILIKE %s ESCAPE '\\'
          )"""
        params.extend([
            ident_like,
            ident_compact_like,
            ident_like,
            ident_compact_like,
            ident_compact_like,
            ident_compact_like,
            ident_compact_like,
            ident_compact_like,
            ident_like,
            ident_compact_like,
            ident_like,
        ])

    if prod_norm:
        prod_name_like = f"%{_escape_ilike_literal(prod_norm)}%"
        prod_words = re.sub(r'\s+', ' ', re.sub(r'[-_/]+', ' ', prod_norm)).strip()
        prod_words_like = f"%{_escape_ilike_literal(prod_words)}%" if prod_words else prod_name_like
        serial_like = f"%{_escape_ilike_literal(prod_raw_trim)}%"
        serial_norm_like = f"%{_escape_ilike_literal(prod_norm)}%"

        sql += """
          AND (
              EXISTS (
                  SELECT 1
                  FROM jsonb_array_elements(
                      CASE WHEN jsonb_typeof(d.payload->'items') = 'array' THEN d.payload->'items' ELSE '[]'::jsonb END
                  ) AS it
                  LEFT JOIN products p
                      ON upper(btrim(COALESCE(NULLIF(p.data->>'sku', ''), p.id))) = upper(btrim(COALESCE(it->>'sku', '')))
                  WHERE COALESCE(it->>'rowType', '') <> 'shipping'
                    AND NOT (d.doc_kind = 'Facturación' AND lower(btrim(COALESCE(it->>'desc', ''))) IN ('envio', 'envío'))
                    AND (
                        translate(
                            lower(
                                COALESCE(
                                    NULLIF(btrim(p.data->>'name'), ''),
                                    CASE
                                        WHEN upper(btrim(COALESCE(it->>'name', it->>'desc', ''))) <> upper(btrim(COALESCE(it->>'sku', '')))
                                            THEN NULLIF(btrim(COALESCE(it->>'name', it->>'desc', '')), '')
                                        ELSE NULL
                                    END,
                                    ''
                                )
                            ),
                            'áéíóúäëïöüàèìòùñ',
                            'aeiouaeiouaeioun'
                        ) ILIKE %s ESCAPE '\\'
                        OR regexp_replace(
                            translate(
                                lower(
                                    COALESCE(
                                        NULLIF(btrim(p.data->>'name'), ''),
                                        CASE
                                            WHEN upper(btrim(COALESCE(it->>'name', it->>'desc', ''))) <> upper(btrim(COALESCE(it->>'sku', '')))
                                                THEN NULLIF(btrim(COALESCE(it->>'name', it->>'desc', '')), '')
                                            ELSE NULL
                                        END,
                                        ''
                                    )
                                ),
                                'áéíóúäëïöüàèìòùñ',
                                'aeiouaeiouaeioun'
                            ),
                            '[-_/]+', ' ', 'g'
                        ) ILIKE %s ESCAPE '\\'
                    )
              )
              OR EXISTS (
                  SELECT 1
                  FROM (SELECT NULLIF(btrim(COALESCE(d.payload->>'sku', '')), '') AS h_sku) hs
                  LEFT JOIN products hp
                      ON hs.h_sku IS NOT NULL
                     AND upper(btrim(COALESCE(NULLIF(hp.data->>'sku', ''), hp.id))) = upper(hs.h_sku)
                  WHERE (hs.h_sku IS NOT NULL OR NULLIF(btrim(COALESCE(d.payload->>'prodName', '')), '') IS NOT NULL)
                    AND (
                        translate(
                            lower(
                                COALESCE(
                                    NULLIF(btrim(hp.data->>'name'), ''),
                                    CASE
                                        WHEN hs.h_sku IS NULL OR upper(btrim(COALESCE(d.payload->>'prodName', ''))) <> upper(hs.h_sku)
                                            THEN NULLIF(btrim(COALESCE(d.payload->>'prodName', '')), '')
                                        ELSE NULL
                                    END,
                                    ''
                                )
                            ),
                            'áéíóúäëïöüàèìòùñ',
                            'aeiouaeiouaeioun'
                        ) ILIKE %s ESCAPE '\\'
                        OR regexp_replace(
                            translate(
                                lower(
                                    COALESCE(
                                        NULLIF(btrim(hp.data->>'name'), ''),
                                        CASE
                                            WHEN hs.h_sku IS NULL OR upper(btrim(COALESCE(d.payload->>'prodName', ''))) <> upper(hs.h_sku)
                                                THEN NULLIF(btrim(COALESCE(d.payload->>'prodName', '')), '')
                                            ELSE NULL
                                        END,
                                        ''
                                    )
                                ),
                                'áéíóúäëïöüàèìòùñ',
                                'aeiouaeiouaeioun'
                            ),
                            '[-_/]+', ' ', 'g'
                        ) ILIKE %s ESCAPE '\\'
                    )
              )
              OR (
                  (
                      d.doc_kind <> 'Facturación'
                      OR NOT EXISTS (
                          SELECT 1
                          FROM salidas ls_chk
                          WHERE (d.salida_ref <> '' AND upper(btrim(ls_chk.id)) = upper(btrim(d.salida_ref)))
                             OR upper(btrim(COALESCE(ls_chk.data->>'facturaId', ''))) = upper(btrim(d.doc_id))
                      )
                  )
                  AND EXISTS (
                      SELECT 1
                      FROM jsonb_array_elements(
                          CASE WHEN jsonb_typeof(d.payload->'items') = 'array' THEN d.payload->'items' ELSE '[]'::jsonb END
                      ) AS it_s
                      WHERE COALESCE(it_s->>'rowType', '') <> 'shipping'
                        AND (
                            EXISTS (
                                SELECT 1
                                FROM jsonb_array_elements_text(
                                    CASE WHEN jsonb_typeof(it_s->'serials') = 'array' THEN it_s->'serials' ELSE '[]'::jsonb END
                                ) AS ser_val
                                WHERE btrim(ser_val) ILIKE %s ESCAPE '\\'
                                   OR translate(lower(btrim(ser_val)), 'áéíóúäëïöüàèìòùñ', 'aeiouaeiouaeioun') ILIKE %s ESCAPE '\\'
                            )
                            OR btrim(COALESCE(it_s->>'serial', '')) ILIKE %s ESCAPE '\\'
                        )
                  )
              )
              OR btrim(COALESCE(d.payload->>'serial', '')) ILIKE %s ESCAPE '\\'
              OR (
                  d.doc_kind IN ('Facturación', 'Reserva')
                  AND EXISTS (
                      SELECT 1
                      FROM salidas ls
                      CROSS JOIN LATERAL jsonb_array_elements(
                          CASE WHEN jsonb_typeof(ls.data->'items') = 'array' THEN ls.data->'items' ELSE '[]'::jsonb END
                      ) AS ls_it
                      CROSS JOIN LATERAL jsonb_array_elements_text(
                          CASE WHEN jsonb_typeof(ls_it->'serials') = 'array' THEN ls_it->'serials' ELSE '[]'::jsonb END
                      ) AS ls_ser
                      WHERE (
                          (d.salida_ref <> '' AND upper(btrim(ls.id)) = upper(btrim(d.salida_ref)))
                          OR (d.doc_kind = 'Facturación' AND upper(btrim(COALESCE(ls.data->>'facturaId', ''))) = upper(btrim(d.doc_id)))
                      )
                        AND (
                            btrim(ls_ser) ILIKE %s ESCAPE '\\'
                            OR translate(lower(btrim(ls_ser)), 'áéíóúäëïöüàèìòùñ', 'aeiouaeiouaeioun') ILIKE %s ESCAPE '\\'
                        )
                  )
              )
              OR (
                  d.doc_kind = 'Reserva'
                  AND NULLIF(btrim(COALESCE(d.payload->>'shipEan', '')), '') IS NOT NULL
                  AND btrim(d.payload->>'shipEan') ILIKE %s ESCAPE '\\'
                  AND (
                      EXISTS (
                          SELECT 1
                          FROM products rp
                          WHERE upper(btrim(COALESCE(NULLIF(rp.data->>'sku', ''), rp.id))) = upper(btrim(COALESCE(d.payload->>'sku', '')))
                            AND btrim(COALESCE(rp.data->>'category', '')) = 'ME'
                      )
                      OR NOT EXISTS (
                          SELECT 1
                          FROM products rp_any
                          WHERE upper(btrim(COALESCE(NULLIF(rp_any.data->>'sku', ''), rp_any.id))) = upper(btrim(COALESCE(d.payload->>'sku', '')))
                      )
                  )
              )
              OR (
                  d.doc_kind = 'Facturación'
                  AND NOT EXISTS (
                      SELECT 1
                      FROM salidas ls_obs
                      WHERE (d.salida_ref <> '' AND upper(btrim(ls_obs.id)) = upper(btrim(d.salida_ref)))
                         OR upper(btrim(COALESCE(ls_obs.data->>'facturaId', ''))) = upper(btrim(d.doc_id))
                  )
                  AND COALESCE(
                      substring(
                          COALESCE(d.payload->>'observaciones', d.payload->>'notes', '')
                          FROM '(?i)SERIAL(?:ES)?(?:\\s*/\\s*EAN)?\\s*:\\s*([^\\r\\n]+)'
                      ),
                      ''
                  ) ILIKE %s ESCAPE '\\'
              )
          )"""
        params.extend([
            prod_name_like,
            prod_words_like,
            prod_name_like,
            prod_words_like,
            serial_like,
            serial_norm_like,
            serial_like,
            serial_like,
            serial_like,
            serial_norm_like,
            serial_like,
            serial_like,
        ])

    sql += "\n        ORDER BY d.doc_date DESC, d.doc_id DESC"
    return sql, params


def _extract_items_serials_py(items: Any) -> List[str]:
    if not isinstance(items, list):
        return []
    out: List[str] = []
    seen: Set[str] = set()
    for it in items:
        if not isinstance(it, dict):
            continue
        if str(it.get('rowType') or '').strip() == 'shipping':
            continue
        raw_serials = it.get('serials')
        candidates: List[str] = []
        if isinstance(raw_serials, list):
            candidates.extend(str(s).strip() for s in raw_serials if str(s or '').strip())
        elif isinstance(raw_serials, str) and raw_serials.strip():
            candidates.extend(s.strip() for s in re.split(r'[\n,;]+', raw_serials) if s.strip())
        if it.get('serial') is not None and str(it.get('serial')).strip():
            candidates.append(str(it.get('serial')).strip())
        for c in candidates:
            low = c.lower()
            if low not in seen:
                seen.add(low)
                out.append(c)
    return out


def _matches_docs_text_py(field_val: Any, query_norm: str) -> bool:
    if not query_norm:
        return False
    field_norm = _normalize_docs_search_text(field_val)
    if not field_norm:
        return False
    if query_norm in field_norm:
        return True
    field_words = re.sub(r'\s+', ' ', re.sub(r'[-_/]+', ' ', field_norm)).strip()
    query_words = re.sub(r'\s+', ' ', re.sub(r'[-_/]+', ' ', query_norm)).strip()
    return bool(query_words and field_words and query_words in field_words)


def _matches_docs_code_py(field_val: Any, query_norm: str, query_compact: str) -> bool:
    if not query_norm:
        return False
    field_norm = _normalize_docs_search_text(field_val)
    if not field_norm:
        return False
    if query_norm in field_norm:
        return True
    if not query_compact:
        return False
    field_compact = _compact_docs_code(field_norm)
    return bool(field_compact and query_compact in field_compact)


def _search_created_documents_python(
    *,
    doc_type: str = 'Todos',
    product_or_serial_q: str = '',
    identity_q: str = '',
    pves: Optional[List[str]] = None,
    date_from: str = '',
    date_to: str = '',
) -> List[Dict[str, Any]]:
    canonical_type = _normalize_doc_type_filter(doc_type)
    prod_norm = _normalize_docs_search_text(product_or_serial_q)
    ident_norm = _normalize_docs_search_text(identity_q)
    ident_compact = _compact_docs_code(identity_q)
    clean_from = str(date_from or '').strip()
    clean_to = str(date_to or '').strip()
    active_pves_norm: Optional[Set[str]] = None
    if pves is not None:
        active_pves_norm = {str(pv).strip().lower() for pv in pves if str(pv or '').strip()}

    catalog_by_sku = _load_products_catalog_by_sku(None)
    non_me_barcodes: Set[str] = {
        _normalize_docs_search_text(pdata.get('barcode'))
        for pdata in catalog_by_sku.values()
        if str(pdata.get('category') or '').strip().upper() != 'ME'
        and _normalize_docs_search_text(pdata.get('barcode'))
    }

    salida_by_id: Dict[str, Dict[str, Any]] = {}
    salidas_by_factura_id: Dict[str, List[Dict[str, Any]]] = {}
    all_salidas_rows: List[Tuple[str, Dict[str, Any]]] = []
    for sal_pk, sal_data in Salida.objects.only('id', 'data').values_list('id', 'data'):
        if not isinstance(sal_data, dict):
            continue
        sid = str(sal_data.get('id') or sal_pk or '').strip()
        all_salidas_rows.append((sid, sal_data))
        if sid:
            salida_by_id[sid.upper()] = sal_data
        fid = str(sal_data.get('facturaId') or '').strip()
        if fid:
            salidas_by_factura_id.setdefault(fid.upper(), []).append(sal_data)

    candidates: List[Dict[str, Any]] = []
    seen_doc_keys: Set[str] = set()

    def push_unique(doc_kind: str, raw_doc: Dict[str, Any], doc_id_override: str = '', extra: Optional[Dict[str, Any]] = None):
        if not isinstance(raw_doc, dict):
            return
        did = str(doc_id_override or raw_doc.get('id') or '').strip()
        if did:
            ukey = f"{doc_kind}::{did.upper()}"
            if ukey in seen_doc_keys:
                return
            seen_doc_keys.add(ukey)
        entry = dict(raw_doc)
        if did:
            entry['id'] = did
        entry['docType'] = doc_kind
        if extra:
            entry.update(extra)
        candidates.append(entry)

    if canonical_type in ('Todos', 'Ingreso'):
        for pk, d in Ingreso.objects.only('id', 'data').values_list('id', 'data'):
            if isinstance(d, dict):
                push_unique('Ingreso', d, str(d.get('id') or pk or ''))

    if canonical_type in ('Todos', 'Salida'):
        for sid, d in all_salidas_rows:
            d_copy = dict(d)
            if d_copy.get('carrierGuide') and len(str(d_copy['carrierGuide'])) > 200:
                d_copy['carrierGuide'] = '__LAZY_IMAGE__'
            push_unique('Salida', d_copy, sid)

    if canonical_type in ('Todos', 'Traslado'):
        for pk, d in Traslado.objects.only('id', 'data').values_list('id', 'data'):
            if isinstance(d, dict):
                push_unique('Traslado', d, str(d.get('id') or pk or ''))

    if canonical_type in ('Todos', 'Reserva'):
        for idx, (pk, d) in enumerate(Reserva.objects.only('id', 'data').values_list('id', 'data')):
            if isinstance(d, dict) and d.get('archived') is True:
                d_copy = dict(d)
                if d_copy.get('receipt') and len(str(d_copy['receipt'])) > 200:
                    d_copy['receipt'] = '__LAZY_IMAGE__'
                fallback_id = str(d_copy.get('id') or pk or f"RES-{str(idx + 1).zfill(4)}")
                eff_date = str(d_copy.get('shipDate') or d_copy.get('date') or '')
                push_unique('Reserva', d_copy, fallback_id, {'date': eff_date})

    if canonical_type in ('Todos', 'Rótulo'):
        meta_obj = AppUser.objects.only('data').filter(id='SYSTEM_METADATA').first()
        if meta_obj and isinstance(meta_obj.data, dict):
            for rot in (meta_obj.data.get('rotulos') or []):
                if isinstance(rot, dict):
                    push_unique('Rótulo', rot, str(rot.get('id') or ''))

    if canonical_type in ('Todos', 'Facturación'):
        for pk, d, sal_ref in Factura.objects.only('id', 'data', 'salida_ref_id').values_list('id', 'data', 'salida_ref_id'):
            if isinstance(d, dict):
                extra_fac: Dict[str, Any] = {'subType': d.get('docType')}
                if sal_ref and not d.get('salidaId'):
                    extra_fac['salidaId'] = sal_ref
                push_unique('Facturación', d, str(d.get('id') or pk or ''), extra_fac)

    def get_doc_product_names(doc: Dict[str, Any]) -> List[str]:
        names: List[str] = []

        def add_clean(raw_name: Any, sku_exclude: str = ''):
            clean = str(raw_name or '').strip()
            if not clean:
                return
            if sku_exclude and clean.upper() == sku_exclude.strip().upper():
                return
            names.append(clean)

        items = doc.get('items')
        is_fac = doc.get('docType') == 'Facturación'
        if isinstance(items, list):
            for it in items:
                if not isinstance(it, dict):
                    continue
                if str(it.get('rowType') or '').strip() == 'shipping':
                    continue
                if is_fac and _normalize_docs_search_text(it.get('desc')) == 'envio':
                    continue
                it_sku = str(it.get('sku') or '').strip()
                cat_p = catalog_by_sku.get(it_sku.upper()) if it_sku else None
                if cat_p and cat_p.get('name'):
                    add_clean(cat_p.get('name'))
                else:
                    add_clean(it.get('name') or it.get('desc'), it_sku)

        h_sku = str(doc.get('sku') or '').strip()
        if h_sku:
            cat_p = catalog_by_sku.get(h_sku.upper())
            if cat_p and cat_p.get('name'):
                add_clean(cat_p.get('name'))
            elif doc.get('prodName'):
                add_clean(doc.get('prodName'), h_sku)
        elif doc.get('prodName'):
            add_clean(doc.get('prodName'))

        return names

    def get_doc_serials(doc: Dict[str, Any]) -> List[str]:
        seen_s: Set[str] = set()
        out_s: List[str] = []

        def add_s(val: Any):
            clean = str(val or '').strip()
            if not clean:
                return
            low = clean.lower()
            if low not in seen_s:
                seen_s.add(low)
                out_s.append(clean)

        kind = doc.get('docType')
        if kind == 'Facturación':
            linked_list: List[Dict[str, Any]] = []
            ref_sid = str(doc.get('salidaId') or '').strip().upper()
            if ref_sid and ref_sid in salida_by_id:
                linked_list.append(salida_by_id[ref_sid])
            did_u = str(doc.get('id') or '').strip().upper()
            if did_u and did_u in salidas_by_factura_id:
                for s_doc in salidas_by_factura_id[did_u]:
                    if s_doc not in linked_list:
                        linked_list.append(s_doc)

            for s_doc in linked_list:
                for ser in _extract_items_serials_py(s_doc.get('items')):
                    add_s(ser)

            if not linked_list:
                direct_ser = _extract_items_serials_py(doc.get('items'))
                for ser in direct_ser:
                    add_s(ser)
                if not direct_ser:
                    obs = str(doc.get('observaciones') or doc.get('notes') or '')
                    for m in _DOCS_OBS_SERIALS_RE.finditer(obs):
                        for tok in re.split(r'[,;]+', m.group(1) or ''):
                            t_clean = tok.strip()
                            if t_clean and _normalize_docs_search_text(t_clean) not in non_me_barcodes:
                                add_s(t_clean)
        else:
            direct_ser = _extract_items_serials_py(doc.get('items'))
            for ser in direct_ser:
                add_s(ser)
            if kind == 'Salida' and not direct_ser and doc.get('ean') and isinstance(doc.get('items'), list):
                has_me = any(
                    isinstance(it, dict) and (
                        str(it.get('category') or '').strip() == 'ME'
                        or str(catalog_by_sku.get(str(it.get('sku') or '').strip().upper(), {}).get('category') or '').strip() == 'ME'
                    )
                    for it in doc['items']
                )
                if has_me:
                    for tok in re.split(r'[,;]+', str(doc.get('ean'))):
                        t_clean = tok.strip()
                        if t_clean and _normalize_docs_search_text(t_clean) not in non_me_barcodes:
                            add_s(t_clean)

        if doc.get('serial') is not None and str(doc.get('serial')).strip():
            add_s(doc.get('serial'))

        if kind == 'Reserva':
            ref_sid = str(doc.get('salidaId') or '').strip().upper()
            if ref_sid and ref_sid in salida_by_id:
                for ser in _extract_items_serials_py(salida_by_id[ref_sid].get('items')):
                    add_s(ser)
            ship_ean = str(doc.get('shipEan') or '').strip()
            if ship_ean:
                h_sku_u = str(doc.get('sku') or '').strip().upper()
                cat_p = catalog_by_sku.get(h_sku_u) if h_sku_u else None
                if cat_p is not None:
                    if str(cat_p.get('category') or '').strip() == 'ME':
                        add_s(ship_ean)
                elif _normalize_docs_search_text(ship_ean) not in non_me_barcodes:
                    add_s(ship_ean)

        return out_s

    def matches_identity(doc: Dict[str, Any]) -> bool:
        if not ident_norm:
            return True
        folios = [doc.get('id')] if doc.get('id') else []
        nit_ccs = [v for v in (doc.get('nit'), doc.get('idCard'), doc.get('cc')) if v]
        clients: List[str] = []
        phones = [v for v in (doc.get('telefono'), doc.get('phone')) if v]

        raw_client = str(doc.get('client') or '').strip()
        if raw_client:
            m = _DOCS_STRUCTURED_CLIENT_RE.match(raw_client)
            if m:
                if m.group(1) and m.group(1).strip():
                    clients.append(m.group(1).strip())
                if m.group(2) and m.group(2).strip():
                    nit_ccs.append(m.group(2).strip())
                if m.group(3) and m.group(3).strip():
                    phones.append(m.group(3).strip())
            else:
                clients.append(raw_client)

        if doc.get('name') and str(doc.get('name')).strip():
            clients.append(str(doc.get('name')).strip())

        return (
            any(_matches_docs_code_py(v, ident_norm, ident_compact) for v in folios)
            or any(_matches_docs_code_py(v, ident_norm, ident_compact) for v in nit_ccs)
            or any(_matches_docs_text_py(v, ident_norm) for v in clients)
            or any(_matches_docs_code_py(v, ident_norm, ident_compact) for v in phones)
        )

    def matches_product_or_serial(doc: Dict[str, Any]) -> bool:
        if not prod_norm:
            return True
        # Agrupación estricta (nombre_producto ILIKE %q% OR serial ILIKE %q%)
        has_name_match = any(_matches_docs_text_py(n, prod_norm) for n in get_doc_product_names(doc))
        if has_name_match:
            return True
        return any(prod_norm in _normalize_docs_search_text(ser) for ser in get_doc_serials(doc))

    filtered: List[Dict[str, Any]] = []
    for doc in candidates:
        doc_date_val = str(doc.get('date') or '').strip()
        if clean_from and doc_date_val < clean_from:
            continue
        if clean_to and doc_date_val > clean_to:
            continue
        if active_pves_norm is not None:
            doc_pve = str(doc.get('pve') or '').strip().lower()
            if not doc_pve or doc_pve not in active_pves_norm:
                continue
        if not matches_product_or_serial(doc):
            continue
        if not matches_identity(doc):
            continue
        filtered.append(doc)

    filtered.sort(key=lambda x: (str(x.get('date') or ''), str(x.get('id') or '')), reverse=True)
    return filtered


def search_created_documents(
    *,
    doc_type: str = 'Todos',
    product_or_serial_q: str = '',
    identity_q: str = '',
    pves: Optional[List[str]] = None,
    date_from: str = '',
    date_to: str = '',
) -> List[Dict[str, Any]]:
    """
    Consulta filtrada de Documentos Creados:
    - En PostgreSQL ejecuta SQL nativo con DISTINCT ON + EXISTS + agrupación con paréntesis
      AND (nombre ILIKE %q% OR serial ILIKE %q%) sin duplicar documentos con múltiples ítems/seriales.
    - En SQLite / otros motores aplica la misma evaluación documental exacta sobre ORM.
    """
    if connection.vendor == 'postgresql':
        sql, params = _build_pg_documents_search_sql(
            doc_type=doc_type,
            product_or_serial_q=product_or_serial_q,
            identity_q=identity_q,
            pves=pves,
            date_from=date_from,
            date_to=date_to,
        )
        results: List[Dict[str, Any]] = []
        with connection.cursor() as cursor:
            cursor.execute(sql, params)
            for doc_kind, doc_id, doc_date, raw_payload in cursor.fetchall():
                decoded = json.loads(raw_payload) if isinstance(raw_payload, (str, bytes)) else raw_payload
                if not isinstance(decoded, dict):
                    continue
                entry = dict(decoded)
                entry['id'] = doc_id
                if doc_kind == 'Facturación':
                    entry['subType'] = decoded.get('docType')
                elif doc_kind == 'Reserva':
                    entry['date'] = doc_date
                entry['docType'] = doc_kind
                results.append(entry)
        return results

    return _search_created_documents_python(
        doc_type=doc_type,
        product_or_serial_q=product_or_serial_q,
        identity_q=identity_q,
        pves=pves,
        date_from=date_from,
        date_to=date_to,
    )


def query_stock_table_summary(
    *,
    categories: Optional[List[str]] = None,
    warehouses: Optional[List[str]] = None,
    products: Optional[List[str]] = None,
    product_name: str = '',
    sort_by: str = 'producto',
    sort_order: str = 'asc',
    page: Optional[int] = None,
    page_size: Optional[int] = None,
) -> Dict[str, Any]:
    """
    Calcula el listado del módulo Stock de forma consistente con la tabla UI:
    - Filtra productos por categoría, selección de SKUs y búsqueda textual (nombre o SKU).
    - Calcula `total` sumando únicamente las bodegas incluidas por el filtro activo
      (todas las bodegas si no hay filtro, varias si se seleccionan varias, o 1 si se filtra por 1).
    - Mantiene `stock_fisico` desglosado por cada bodega incluida (junto con seriales ME disponibles).
    - Aplica ordenamiento (`producto`, `categoria`, `total`) sobre el total filtrado antes de paginar,
      garantizando que la paginación, el ordenamiento y los filtros nunca entren en conflicto.
    """
    clean_categories = {str(c).strip() for c in (categories or []) if str(c or '').strip()}
    clean_products_upper = {str(s).strip().upper() for s in (products or []) if str(s or '').strip()}
    clean_name_norm = _normalize_docs_search_text(product_name)
    clean_warehouses_filter = list(dict.fromkeys(
        str(w).strip() for w in (warehouses or []) if str(w or '').strip()
    ))

    base_warehouses: List[str] = []
    for w_id, w_data in Warehouse.objects.only('id', 'data').values_list('id', 'data'):
        if isinstance(w_data, str) and w_data.strip():
            wh_name = w_data.strip()
        elif isinstance(w_data, dict) and str(w_data.get('name') or '').strip():
            wh_name = str(w_data.get('name')).strip()
        else:
            wh_name = str(w_id or '').strip()
        if wh_name and wh_name not in base_warehouses:
            base_warehouses.append(wh_name)

    matched_products: List[Dict[str, Any]] = []
    target_skus: Set[str] = set()
    catalog_by_sku: Dict[str, Dict[str, Any]] = {}

    for pid, pdata in Product.objects.only('id', 'data').values_list('id', 'data'):
        if not isinstance(pdata, dict):
            continue
        sku = str(pdata.get('sku') or pid or '').strip()
        if not sku:
            continue
        sku_upper = sku.upper()
        name = str(pdata.get('name') or sku).strip()
        category = str(pdata.get('category') or '').strip()

        if clean_products_upper and sku_upper not in clean_products_upper:
            continue
        if clean_categories and category not in clean_categories:
            continue
        if clean_name_norm:
            if clean_name_norm not in _normalize_docs_search_text(name) and clean_name_norm not in _normalize_docs_search_text(sku):
                continue

        prod_entry = dict(pdata)
        prod_entry['sku'] = sku
        prod_entry['name'] = name
        prod_entry['category'] = category
        matched_products.append(prod_entry)
        target_skus.add(sku)
        catalog_by_sku[sku_upper] = prod_entry

    live_stock, live_serials = _compute_live_stock_and_serials(
        target_skus=target_skus,
        catalog_by_sku=catalog_by_sku,
    ) if target_skus else ({}, {})

    # Si no existen filas en la tabla warehouses pero sí movimientos con bodega, descubrirlas ordenadamente
    if not base_warehouses:
        discovered: List[str] = []
        for sku_wh_map in live_stock.values():
            for wh_k in sku_wh_map.keys():
                clean_wh_k = str(wh_k or '').strip()
                if clean_wh_k and clean_wh_k not in discovered:
                    discovered.append(clean_wh_k)
        base_warehouses = sorted(discovered)

    is_consolidated = len(clean_warehouses_filter) == 0
    if is_consolidated:
        warehouses_to_list = list(base_warehouses)
    else:
        selected_set = set(clean_warehouses_filter)
        ordered_selected = [w for w in base_warehouses if w in selected_set]
        for w in clean_warehouses_filter:
            if w not in ordered_selected:
                ordered_selected.append(w)
        warehouses_to_list = ordered_selected

    rows: List[Dict[str, Any]] = []
    for p in matched_products:
        sku = p['sku']
        sku_stock_map = live_stock.get(sku, {})
        sku_serials_map = live_serials.get(sku, {})

        if is_consolidated:
            extra_whs = [
                str(w).strip()
                for w, q in sku_stock_map.items()
                if str(w or '').strip()
                and str(w).strip() not in base_warehouses
                and int(q or 0) != 0
            ]
            included_warehouses = list(base_warehouses) + extra_whs
        else:
            included_warehouses = warehouses_to_list

        total_qty = 0
        breakdown: List[Dict[str, Any]] = []
        for wh in included_warehouses:
            qty = int(sku_stock_map.get(wh, 0) or 0)
            total_qty += qty
            item_breakdown: Dict[str, Any] = {
                'warehouse': wh,
                'qty': qty,
            }
            if p['category'] == 'ME':
                item_breakdown['serials'] = sorted(sku_serials_map.get(wh, set()))
            breakdown.append(item_breakdown)

        rows.append({
            'sku': sku,
            'name': p['name'],
            'category': p['category'],
            'bodega': 'GLOBAL' if is_consolidated else ', '.join(included_warehouses),
            'total': total_qty,
            'stock_fisico': breakdown,
        })

    clean_sort = str(sort_by or 'producto').strip().lower()
    is_desc = str(sort_order or 'asc').strip().lower() == 'desc'

    if clean_sort == 'total':
        rows.sort(key=lambda r: _normalize_docs_search_text(r['name']))
        rows.sort(key=lambda r: r['total'], reverse=is_desc)
    elif clean_sort == 'categoria':
        rows.sort(key=lambda r: _normalize_docs_search_text(r['name']))
        rows.sort(key=lambda r: _normalize_docs_search_text(r['category']), reverse=is_desc)
    else:
        rows.sort(key=lambda r: _normalize_docs_search_text(r['name']), reverse=is_desc)

    total_count = len(rows)
    grand_total_units = sum(r['total'] for r in rows)

    if page is not None or page_size is not None:
        eff_page = max(1, int(page or 1))
        eff_size = max(1, min(1000, int(page_size or 50)))
        total_pages = max(1, (total_count + eff_size - 1) // eff_size)
        start_idx = (eff_page - 1) * eff_size
        paginated_rows = rows[start_idx:start_idx + eff_size]
    else:
        eff_page = 1
        eff_size = total_count if total_count > 0 else 1
        total_pages = 1
        paginated_rows = rows

    return {
        'isConsolidated': is_consolidated,
        'warehousesIncluded': warehouses_to_list,
        'totalCount': total_count,
        'grandTotalUnits': grand_total_units,
        'page': eff_page,
        'pageSize': eff_size,
        'totalPages': total_pages,
        'results': paginated_rows,
    }
