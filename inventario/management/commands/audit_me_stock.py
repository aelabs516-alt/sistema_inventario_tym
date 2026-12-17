from typing import Dict, List, Set

from django.core.management.base import BaseCommand
from django.db import transaction

from inventario.models import Ingreso, Product, Salida, Traslado
from inventario.services import (
    _compute_live_stock_and_serials,
    _extract_item_clean_serials,
    _inventory_event_sort_key,
    _is_damaged_condition,
    _load_products_catalog_by_sku,
    _normalize_inventory_date,
)


class Command(BaseCommand):
    help = (
        "Audita y opcionalmente sanea desfases entre stock numérico y seriales ME "
        "en ingresos, traslados y salidas. Por defecto opera en modo solo lectura (--dry-run)."
    )

    def add_arguments(self, parser):
        parser.add_argument(
            "--apply",
            action="store_true",
            default=False,
            help="Aplica en BD las correcciones seguras (trim, deduplicación y paridad qty=len(serials) cuando hay seriales).",
        )
        parser.add_argument(
            "--sku",
            type=str,
            default="",
            help="Filtra la auditoría y muestra el historial cronológico detallado de un SKU específico.",
        )

    def handle(self, *args, **options):
        apply_changes = bool(options.get("apply"))
        filter_sku_raw = str(options.get("sku") or "").strip()
        filter_sku_upper = filter_sku_raw.upper()

        catalog = _load_products_catalog_by_sku(None)
        me_skus_upper: Set[str] = {
            sku_u
            for sku_u, pdata in catalog.items()
            if str(pdata.get("category") or "").strip() == "ME"
        }

        if filter_sku_upper:
            me_skus_upper = {s for s in me_skus_upper if s == filter_sku_upper}
            if not me_skus_upper:
                # Permitir inspeccionar aunque el producto no esté marcado como ME
                me_skus_upper = {filter_sku_upper}

        doc_fixes: List[str] = []
        manual_review: List[str] = []
        timeline_rows = []

        def process_collection(label: str, model_cls, kind_priority: int):
            for obj in model_cls.objects.all():
                d = obj.data
                if not isinstance(d, dict):
                    continue
                changed = False

                for wh_key in ("warehouse", "originWarehouse", "destWarehouse"):
                    if wh_key in d and isinstance(d[wh_key], str) and d[wh_key] != d[wh_key].strip():
                        d[wh_key] = d[wh_key].strip()
                        changed = True

                raw_date = d.get("date")
                norm_date = _normalize_inventory_date(raw_date)
                if norm_date and norm_date != raw_date:
                    doc_fixes.append(f"[FECHA NORMALIZADA] {label} {obj.id} | {raw_date!r} -> {norm_date!r}")
                    d["date"] = norm_date
                    changed = True

                cond = str(d.get("condition") or "").strip()
                is_damaged = label == "INGRESO" and _is_damaged_condition(cond)
                items = d.get("items") or []
                doc_touches_target = False

                for item in items:
                    if not isinstance(item, dict):
                        continue
                    sku_raw = str(item.get("sku") or "")
                    sku = sku_raw.strip()
                    if sku != sku_raw:
                        item["sku"] = sku
                        changed = True

                    if sku.upper() not in me_skus_upper:
                        continue
                    doc_touches_target = True

                    if isinstance(item.get("warehouse"), str) and item["warehouse"] != item["warehouse"].strip():
                        item["warehouse"] = item["warehouse"].strip()
                        changed = True

                    raw_serials = item.get("serials") or []
                    clean_serials = _extract_item_clean_serials(item, deduplicate=True)
                    if clean_serials != raw_serials:
                        doc_fixes.append(
                            f"[SERIALES NORMALIZADOS] {label} {obj.id} | SKU={sku} | {raw_serials} -> {clean_serials}"
                        )
                        item["serials"] = clean_serials
                        changed = True

                    try:
                        qty = int(item.get("qty") or 0)
                    except (TypeError, ValueError):
                        qty = 0

                    if is_damaged and clean_serials:
                        manual_review.append(
                            f"[INGRESO DAÑADO] {obj.id} | SKU={sku} | Bodega={d.get('warehouse')} | "
                            f"qty={qty} | seriales={clean_serials} (ahora excluidos de stock y seriales vendibles)."
                        )

                    if qty != len(clean_serials):
                        if len(clean_serials) > 0:
                            doc_fixes.append(
                                f"[PARIDAD QTY] {label} {obj.id} | SKU={sku} | qty {qty} -> {len(clean_serials)} "
                                f"(seriales={clean_serials})"
                            )
                            item["qty"] = len(clean_serials)
                            changed = True
                        else:
                            manual_review.append(
                                f"[SIN SERIALES] {label} {obj.id} | SKU={sku} | "
                                f"Bodega={d.get('warehouse') or d.get('originWarehouse')} | qty={qty} pero serials=[]. "
                                f"Revisar y asignar seriales manualmente."
                            )

                    if filter_sku_upper:
                        wh_desc = (
                            f"{d.get('originWarehouse', '')} -> {d.get('destWarehouse', '')}"
                            if label == "TRASLADO"
                            else str(d.get("warehouse") or item.get("warehouse") or "")
                        )
                        timeline_rows.append((
                            _inventory_event_sort_key(obj.id, d, obj.created_at, kind_priority),
                            f"{d.get('date', '')} | {label:8s} | {obj.id:12s} | Bodega={wh_desc} | "
                            f"Cond={cond or '-'} | qty={item.get('qty')} | seriales({len(clean_serials)})={clean_serials}",
                        ))

                if label == "SALIDA" and doc_touches_target and changed:
                    me_serials_doc = [
                        s
                        for it in items
                        if isinstance(it, dict)
                        and str(catalog.get(str(it.get("sku") or "").strip().upper(), {}).get("category") or it.get("category") or "").strip() == "ME"
                        for s in (it.get("serials") or [])
                    ]
                    if me_serials_doc:
                        d["ean"] = ", ".join(dict.fromkeys(me_serials_doc))

                if changed and apply_changes:
                    obj.data = d
                    obj.save()

        with transaction.atomic():
            process_collection("INGRESO", Ingreso, 0)
            process_collection("TRASLADO", Traslado, 1)
            process_collection("SALIDA", Salida, 2)

            target_skus = {filter_sku_raw} if filter_sku_raw else None
            raw_stock, serials_map = _compute_live_stock_and_serials(
                target_skus=target_skus,
                catalog_by_sku=catalog,
                sync_me_stock_with_serials=False,
            )
            synced_stock, _ = _compute_live_stock_and_serials(
                target_skus=target_skus,
                catalog_by_sku=catalog,
                sync_me_stock_with_serials=True,
            )

        mode_label = "APLICADO EN BD" if apply_changes else "DRY-RUN (solo lectura; use --apply para guardar)"
        self.stdout.write(self.style.NOTICE(f"=== AUDITORÍA DE STOCK Y SERIALES ME [{mode_label}] ==="))

        if filter_sku_upper and timeline_rows:
            self.stdout.write(f"\nHistorial cronológico para {filter_sku_upper}:")
            for _, row_str in sorted(timeline_rows, key=lambda x: x[0]):
                self.stdout.write(f"  {row_str}")

        self.stdout.write(f"\nCorrecciones automáticas seguras ({len(doc_fixes)}):")
        if doc_fixes:
            for line in doc_fixes:
                self.stdout.write(f"  {line}")
        else:
            self.stdout.write("  Ninguna.")

        self.stdout.write(f"\nCasos para revisión manual ({len(manual_review)}):")
        if manual_review:
            for line in manual_review:
                self.stdout.write(self.style.WARNING(f"  {line}"))
        else:
            self.stdout.write("  Ninguno.")

        self.stdout.write("\nComparativa stock bruto (SUM qty) vs stock sincronizado (seriales sanos disponibles):")
        mismatches = 0
        all_skus = sorted(set(raw_stock.keys()) | set(serials_map.keys()))
        for sku in all_skus:
            if sku.upper() not in me_skus_upper:
                continue
            whs = sorted(set(raw_stock.get(sku, {}).keys()) | set(serials_map.get(sku, {}).keys()))
            for wh in whs:
                q_raw = raw_stock.get(sku, {}).get(wh, 0)
                s_avail = sorted(serials_map.get(sku, {}).get(wh, set()))
                q_sync = synced_stock.get(sku, {}).get(wh, 0)
                if q_raw != len(s_avail) or filter_sku_upper:
                    if q_raw != len(s_avail):
                        mismatches += 1
                    self.stdout.write(
                        f"  SKU={sku} | Bodega='{wh}' | qty_bruto={q_raw} | "
                        f"stock_ventas_sync={q_sync} | seriales_disponibles({len(s_avail)})={s_avail}"
                    )

        if mismatches == 0:
            self.stdout.write(self.style.SUCCESS("  0 desfases entre qty bruto y seriales disponibles."))
