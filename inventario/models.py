import re
from typing import Optional, Tuple
from django.db import models
from django.utils import timezone


FACTURA_TYPE_SPECS = {
    'Cotización': {'prefix': 'COT', 'base_number': 1000, 'padding': 4},
    'Pre-Factura': {'prefix': 'PRE', 'base_number': 1000, 'padding': 4},
    'Factura De Venta': {'prefix': 'FAC', 'base_number': 1000, 'padding': 4},
}

FACTURA_PREFIX_TO_TYPE = {
    spec['prefix']: doc_type for doc_type, spec in FACTURA_TYPE_SPECS.items()
}

SALIDA_SERIES_SPECS = {
    'Salida': {'series': 'SAL', 'prefix': 'SAL', 'base_number': 0, 'padding': 4},
    'Salida Excel': {'series': 'SAL-XLS', 'prefix': 'SAL-XLS', 'base_number': 0, 'padding': 4},
}

_FACTURA_ID_RE = re.compile(r'^(COT|PRE|FAC)-(\d+)$', re.IGNORECASE)
_SALIDA_XLS_ID_RE = re.compile(r'^SAL-XLS-(\d+)$', re.IGNORECASE)
_SALIDA_ID_RE = re.compile(r'^SAL-(\d+)$', re.IGNORECASE)


def normalize_factura_doc_type(raw_doc_type: Optional[str], doc_id: Optional[str] = "") -> Optional[str]:
    if doc_id:
        m = _FACTURA_ID_RE.match(str(doc_id).strip())
        if m:
            return FACTURA_PREFIX_TO_TYPE.get(m.group(1).upper())

    if not raw_doc_type:
        return None
    norm = str(raw_doc_type).strip().lower()
    if norm in ('cotización', 'cotizacion', 'cot'):
        return 'Cotización'
    if norm in ('pre-factura', 'prefactura', 'pre factura', 'pre'):
        return 'Pre-Factura'
    if norm in ('factura de venta', 'factura', 'fac'):
        return 'Factura De Venta'
    return None


def extract_factura_consecutive(doc_id: Optional[str], raw_doc_type: Optional[str] = None) -> Tuple[Optional[str], Optional[int]]:
    clean_id = str(doc_id or '').strip()
    m = _FACTURA_ID_RE.match(clean_id)
    if m:
        prefix = m.group(1).upper()
        num = int(m.group(2))
        return FACTURA_PREFIX_TO_TYPE.get(prefix), num

    canonical_type = normalize_factura_doc_type(raw_doc_type, clean_id)
    if canonical_type and clean_id:
        tail = re.search(r'(\d+)$', clean_id)
        if tail:
            return canonical_type, int(tail.group(1))
    return canonical_type, None


def extract_salida_series_and_consecutive(doc_id: Optional[str]) -> Tuple[Optional[str], Optional[int]]:
    clean_id = str(doc_id or '').strip()
    if not clean_id:
        return None, None
    m_xls = _SALIDA_XLS_ID_RE.match(clean_id)
    if m_xls:
        return 'SAL-XLS', int(m_xls.group(1))
    m_sal = _SALIDA_ID_RE.match(clean_id)
    if m_sal:
        return 'SAL', int(m_sal.group(1))
    return None, None


class AuditedIndexedModel(models.Model):
    """
    Modelo base abstracto con columnas indexadas B-Tree para llaves foráneas lógicas
    (user_id, company_id, product_id), fechas de auditoría (created_at) y filtros
    compuestos de inventario/movimientos (sucursal_id + sku, estado + fecha).
    Totalmente retrocompatible con el almacenamiento documental en `data` (JSONB).
    """
    id = models.CharField(max_length=255, primary_key=True)
    data = models.JSONField()

    # Columnas indexadas (B-Tree) para consultas rápidas y filtrado sin Full Table Scan
    user_id = models.CharField(max_length=255, null=True, blank=True, db_index=True)
    company_id = models.CharField(max_length=255, null=True, blank=True, db_index=True)
    product_id = models.CharField(max_length=255, null=True, blank=True, db_index=True)
    sucursal_id = models.CharField(max_length=255, null=True, blank=True, db_index=True)
    sku = models.CharField(max_length=255, null=True, blank=True, db_index=True)
    estado = models.CharField(max_length=120, null=True, blank=True, db_index=True)
    fecha = models.CharField(max_length=64, null=True, blank=True, db_index=True)
    created_at = models.DateTimeField(default=timezone.now, null=True, blank=True, db_index=True)
    updated_at = models.DateTimeField(auto_now=True, null=True, blank=True)

    class Meta:
        abstract = True

    def sync_indexed_fields_from_data(self):
        if not isinstance(self.data, dict):
            return
        d = self.data
        # SKU / Product ID
        extracted_sku = d.get('sku')
        if not extracted_sku and isinstance(d.get('items'), list) and len(d['items']) > 0:
            first_item = d['items'][0]
            if isinstance(first_item, dict):
                extracted_sku = first_item.get('sku') or first_item.get('desc')
        if extracted_sku:
            self.sku = str(extracted_sku)[:255]
            self.product_id = str(extracted_sku)[:255]

        # Sucursal / Bodega / Punto de Venta
        sucursal = d.get('warehouse') or d.get('originWarehouse') or d.get('pve') or d.get('sucursal_id')
        if sucursal:
            self.sucursal_id = str(sucursal)[:255]

        # Estado / Condición / Tipo
        estado = d.get('status') or d.get('condition') or d.get('estado') or d.get('docType') or d.get('category')
        if estado:
            self.estado = str(estado)[:120]

        # Fecha de operación
        fecha = d.get('date') or d.get('fecha') or d.get('createdAt')
        if fecha:
            self.fecha = str(fecha)[:64]

        # Usuario / Vendedor
        user_ref = d.get('user_id') or d.get('email') or d.get('seller')
        if user_ref:
            self.user_id = str(user_ref)[:255]

        # Compañía / Cliente NIT
        company_ref = d.get('company_id') or d.get('nit') or d.get('idCard')
        if company_ref:
            self.company_id = str(company_ref)[:255]

    def save(self, *args, **kwargs):
        self.sync_indexed_fields_from_data()
        super().save(*args, **kwargs)

    def __str__(self):
        return str(self.id)


class AppUser(AuditedIndexedModel):
    class Meta:
        db_table = 'app_users'
        indexes = [
            models.Index(fields=['user_id', 'created_at'], name='idx_appuser_user_created'),
        ]


class Product(AuditedIndexedModel):
    class Meta:
        db_table = 'products'
        indexes = [
            models.Index(fields=['sucursal_id', 'sku'], name='idx_product_sucursal_sku'),
            models.Index(fields=['estado', 'fecha'], name='idx_product_estado_fecha'),
        ]


class Warehouse(AuditedIndexedModel):
    class Meta:
        db_table = 'warehouses'


class Pve(AuditedIndexedModel):
    class Meta:
        db_table = 'pves'


class Carrier(AuditedIndexedModel):
    class Meta:
        db_table = 'carriers'


class Seller(AuditedIndexedModel):
    class Meta:
        db_table = 'sellers'


class Ingreso(AuditedIndexedModel):
    class Meta:
        db_table = 'ingresos'
        indexes = [
            models.Index(fields=['sucursal_id', 'sku'], name='idx_ingreso_sucursal_sku'),
            models.Index(fields=['estado', 'fecha'], name='idx_ingreso_estado_fecha'),
        ]


class Salida(AuditedIndexedModel):
    series = models.CharField(max_length=32, null=True, blank=True, db_index=True)
    consecutive_number = models.BigIntegerField(null=True, blank=True, db_index=True)
    idempotency_key = models.CharField(max_length=128, null=True, blank=True, db_index=True)
    venta_num = models.CharField(max_length=128, null=True, blank=True, db_index=True)

    def sync_indexed_fields_from_data(self):
        super().sync_indexed_fields_from_data()
        parsed_series, parsed_num = extract_salida_series_and_consecutive(self.id)
        self.series = parsed_series
        self.consecutive_number = parsed_num

        d = self.data if isinstance(self.data, dict) else {}
        raw_idem = self.idempotency_key or d.get('idempotency_key')
        clean_idem = str(raw_idem or '').strip()
        self.idempotency_key = clean_idem[:128] if clean_idem else None

        raw_vnum = d.get('ventaNum')
        clean_vnum = str(raw_vnum or '').strip()
        self.venta_num = clean_vnum[:128] if clean_vnum else None

    class Meta:
        db_table = 'salidas'
        indexes = [
            models.Index(fields=['sucursal_id', 'sku'], name='idx_salida_sucursal_sku'),
            models.Index(fields=['estado', 'fecha'], name='idx_salida_estado_fecha'),
        ]
        constraints = [
            models.UniqueConstraint(
                fields=['series', 'consecutive_number'],
                name='uniq_salida_series_consec',
            ),
            models.UniqueConstraint(
                fields=['idempotency_key'],
                name='uniq_salida_idempotency_key',
            ),
        ]


class Traslado(AuditedIndexedModel):
    class Meta:
        db_table = 'traslados'
        indexes = [
            models.Index(fields=['sucursal_id', 'sku'], name='idx_traslado_sucursal_sku'),
            models.Index(fields=['estado', 'fecha'], name='idx_traslado_estado_fecha'),
        ]


class Reserva(AuditedIndexedModel):
    class Meta:
        db_table = 'reservas'
        indexes = [
            models.Index(fields=['sucursal_id', 'sku'], name='idx_reserva_sucursal_sku'),
            models.Index(fields=['estado', 'fecha'], name='idx_reserva_estado_fecha'),
        ]


class Factura(AuditedIndexedModel):
    doc_type = models.CharField(max_length=64, null=True, blank=True, db_index=True)
    consecutive_number = models.BigIntegerField(null=True, blank=True, db_index=True)
    idempotency_key = models.CharField(max_length=128, null=True, blank=True, db_index=True)
    salida_ref_id = models.CharField(max_length=255, null=True, blank=True, db_index=True)

    def sync_indexed_fields_from_data(self):
        super().sync_indexed_fields_from_data()
        d = self.data if isinstance(self.data, dict) else {}
        parsed_type, parsed_num = extract_factura_consecutive(self.id, d.get('docType'))
        self.doc_type = parsed_type
        self.consecutive_number = parsed_num

        raw_idem = self.idempotency_key or d.get('idempotency_key')
        clean_idem = str(raw_idem or '').strip()
        self.idempotency_key = clean_idem[:128] if clean_idem else None

        raw_salida = self.salida_ref_id or d.get('salidaId')
        clean_salida = str(raw_salida or '').strip()
        self.salida_ref_id = clean_salida[:255] if clean_salida else None

    class Meta:
        db_table = 'facturas'
        indexes = [
            models.Index(fields=['company_id', 'fecha'], name='idx_factura_company_fecha'),
            models.Index(fields=['estado', 'fecha'], name='idx_factura_estado_fecha'),
        ]
        constraints = [
            models.UniqueConstraint(
                fields=['doc_type', 'consecutive_number'],
                name='uniq_factura_doctype_consec',
            ),
            models.UniqueConstraint(
                fields=['idempotency_key'],
                name='uniq_factura_idempotency_key',
            ),
            models.UniqueConstraint(
                fields=['salida_ref_id'],
                name='uniq_factura_salida_ref',
            ),
        ]


class Garantia(AuditedIndexedModel):
    class Meta:
        db_table = 'garantias'
        indexes = [
            models.Index(fields=['estado', 'fecha'], name='idx_garantia_estado_fecha'),
            models.Index(fields=['product_id', 'created_at'], name='idx_garantia_prod_created'),
        ]


class ActiveSession(models.Model):
    """
    Tabla dedicada en PostgreSQL para almacenamiento y auditoría centralizada de sesiones
    entre múltiples workers de Gunicorn, con control de Idle Timeout, Absolute Timeout
    y revocación inmediata por usuario.
    """
    session_key = models.CharField(max_length=128, primary_key=True, db_index=True)
    user_id = models.CharField(max_length=255, db_index=True)
    ip_address = models.CharField(max_length=64, null=True, blank=True)
    user_agent = models.CharField(max_length=512, null=True, blank=True)
    created_at = models.DateTimeField(default=timezone.now, db_index=True)
    last_activity = models.DateTimeField(default=timezone.now, db_index=True)
    expires_at = models.DateTimeField(db_index=True)
    is_revoked = models.BooleanField(default=False, db_index=True)

    class Meta:
        db_table = 'active_sessions'
        indexes = [
            models.Index(fields=['user_id', 'is_revoked'], name='idx_sess_user_revoked'),
            models.Index(fields=['is_revoked', 'expires_at'], name='idx_sess_revoked_expires'),
        ]

    def __str__(self):
        return f"{self.user_id} ({self.session_key[:8]}...)"


class DocumentSequence(models.Model):
    """
    Tabla de control atómico de consecutivos por tipo/serie de documento.
    Bloqueada mediante SELECT ... FOR UPDATE dentro de transaction.atomic()
    para garantizar asignación secuencial única sin condiciones de carrera
    entre múltiples usuarios y workers concurrentes.
    """
    doc_type = models.CharField(max_length=64, primary_key=True)
    prefix = models.CharField(max_length=16, unique=True)
    last_number = models.BigIntegerField(default=0)
    padding = models.PositiveSmallIntegerField(default=4)
    updated_at = models.DateTimeField(auto_now=True)

    class Meta:
        db_table = 'document_sequences'

    def __str__(self):
        return f"{self.doc_type} -> {self.prefix}-{str(self.last_number).zfill(self.padding)}"


class IdempotencyRecord(models.Model):
    """
    Registro transaccional de llaves de idempotencia (UUID) en base de datos
    para prevenir creación duplicada de documentos comerciales y descuentos
    de inventario ante clics repetidos, reintentos de red o envíos simultáneos.
    """
    idempotency_key = models.CharField(max_length=128, primary_key=True)
    scope = models.CharField(max_length=64, db_index=True)
    user_id = models.CharField(max_length=255, db_index=True)
    request_hash = models.CharField(max_length=64)
    resource_id = models.CharField(max_length=255, db_index=True)
    secondary_resource_id = models.CharField(max_length=255, null=True, blank=True)
    response_payload = models.JSONField()
    created_at = models.DateTimeField(default=timezone.now, db_index=True)

    class Meta:
        db_table = 'idempotency_records'
        indexes = [
            models.Index(fields=['scope', 'created_at'], name='idx_idemp_scope_created'),
            models.Index(fields=['user_id', 'created_at'], name='idx_idemp_user_created'),
        ]

    def __str__(self):
        return f"{self.scope}:{self.idempotency_key} -> {self.resource_id}"