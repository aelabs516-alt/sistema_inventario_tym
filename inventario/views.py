import json
import re
from functools import wraps
from typing import List, Optional
from urllib.parse import unquote
from django.db import IntegrityError, connection, transaction
from django.db.models import Q
from django.http import JsonResponse
from django.views.decorators.csrf import csrf_exempt
from django.views.decorators.http import require_http_methods
from django.views.decorators.cache import never_cache
from rest_framework import generics

from core.security import (
    register_authenticated_session,
    invalidate_session,
    revoke_user_sessions,
)
from .models import (
    AppUser, Product, Warehouse, Pve, Carrier, Seller,
    Ingreso, Salida, Traslado, Reserva, Factura, Garantia,
)
from .schemas import parse_login_payload, sanitize_scalar, validate_and_sanitize_payload
from .serializers import ProductSerializer
from .services import (
    BillingValidationError,
    ConcurrencyConflictError,
    create_factura_atomic,
    create_salida_and_optional_factura_atomic,
    get_next_consecutive_preview,
    query_stock_table_summary,
    search_created_documents,
    sync_linked_factura_serials_from_salida,
    sync_sequence_floor_if_needed,
    validate_inventory_document_deletion,
    validate_inventory_document_mutation,
)

MODEL_MAPPING = {
    'users': AppUser,
    'products': Product,
    'warehouses': Warehouse,
    'pve': Pve,
    'carriers': Carrier,
    'sellers': Seller,
    'ingresos': Ingreso,
    'salidas': Salida,
    'traslados': Traslado,
    'reservas': Reserva,
    'facturacion': Factura,
    'garantias': Garantia,
}

ID_FIELDS = {
    'users': 'email',
    'products': 'sku',
    'warehouses': None,
    'pve': None,
    'carriers': None,
    'sellers': 'name',
    'ingresos': 'id',
    'salidas': 'id',
    'traslados': 'id',
    'reservas': 'id',
    'facturacion': 'id',
    'garantias': 'id',
}


def require_auth(view_func):
    @wraps(view_func)
    def _wrapped_view(request, *args, **kwargs):
        if not request.session.get('active_user_email'):
            return JsonResponse({'error': 'Unauthorized'}, status=401)
        return view_func(request, *args, **kwargs)
    return _wrapped_view


def _must_force_password_change(user_data: dict, raw_password: str = "") -> bool:
    if not isinstance(user_data, dict):
        return False
    return bool(user_data.get('mustChangePassword') is True or raw_password == "2026TyM*" or user_data.get('password') == "2026TyM*")


def _find_user_for_login(identity: str):
    """
    Busca un usuario por correo (PK) o username evitando escanear toda la tabla
    con fotos Base64 cuando existen índices o JSONB en PostgreSQL.
    """
    user_record = (
        AppUser.objects.exclude(id='SYSTEM_METADATA')
        .only('id', 'data')
        .filter(Q(id__iexact=identity) | Q(user_id__iexact=identity))
        .first()
    )
    if user_record:
        return user_record

    try:
        user_record = (
            AppUser.objects.exclude(id='SYSTEM_METADATA')
            .only('id', 'data')
            .filter(data__username__iexact=identity)
            .first()
        )
        if user_record:
            return user_record
    except Exception:
        pass

    for u in AppUser.objects.exclude(id='SYSTEM_METADATA').only('id', 'data'):
        d = u.data
        if isinstance(d, dict):
            if d.get('email', '').lower() == identity or d.get('username', '').lower() == identity:
                return u
    return None


@csrf_exempt
@require_http_methods(["POST"])
def login_view(request):
    try:
        raw_body = json.loads(request.body)
        include_state = bool(isinstance(raw_body, dict) and raw_body.get('include_state'))
        credentials = parse_login_payload(raw_body)
        email = credentials['email']
        password = credentials['password']

        # Cuenta administradora base de respaldo/inicialización
        if (email == 'admin' or email == 'admin@inventario.com') and password == '123456':
            user_obj = AppUser.objects.only('id', 'data').filter(id='admin@inventario.com').first()
            if not user_obj:
                default_admin = {
                    "email": "admin@inventario.com",
                    "username": "ADMIN",
                    "password": "123456",
                    "name": "Administrador",
                    "role": "Administrador",
                    "perms": []
                }
                user_obj = AppUser.objects.create(id='admin@inventario.com', data=default_admin)
            # Rotación obligatoria de session_id (Anti-Session Fixation)
            register_authenticated_session(request, 'admin@inventario.com')
            payload = {'success': True, 'user': user_obj.data}
            if include_state and not _must_force_password_change(user_obj.data, password):
                payload['state'] = build_lightweight_init_state(active_email='admin@inventario.com')
            return JsonResponse(payload)

        user_record = _find_user_for_login(email)
        if user_record and isinstance(user_record.data, dict) and user_record.data.get('password') == password:
            register_authenticated_session(request, user_record.id)
            payload = {'success': True, 'user': user_record.data}
            if include_state and not _must_force_password_change(user_record.data, password):
                payload['state'] = build_lightweight_init_state(active_email=user_record.id)
            return JsonResponse(payload)

        return JsonResponse({'error': 'Credenciales inválidas'}, status=401)
    except ValueError as ve:
        return JsonResponse({'error': str(ve)}, status=400)
    except Exception as e:
        return JsonResponse({'error': str(e)}, status=500)


@csrf_exempt
@require_http_methods(["POST"])
def logout_view(request):
    invalidate_session(request)
    return JsonResponse({'success': True})


def validate_strong_password(pwd: str) -> str:
    """
    Valida que la contraseña cumpla con el factor de seguridad:
    - Mínimo 8 caracteres
    - Al menos una letra mayúscula
    - Al menos una letra minúscula
    - Al menos un número
    - Al menos un carácter especial
    Retorna cadena vacía si es válida, o mensaje de error si no cumple.
    """
    if not isinstance(pwd, str) or len(pwd) < 8:
        return "La contraseña debe tener mínimo 8 caracteres."
    if not re.search(r"[A-ZÁÉÍÓÚÑ]", pwd):
        return "La contraseña debe incluir al menos una letra mayúscula."
    if not re.search(r"[a-záéíóúñ]", pwd):
        return "La contraseña debe incluir al menos una letra minúscula."
    if not re.search(r"[0-9]", pwd):
        return "La contraseña debe incluir al menos un número."
    if not re.search(r"[^A-Za-z0-9ÁÉÍÓÚÑáéíóúñ\s]", pwd):
        return "La contraseña debe incluir al menos un carácter especial (ej. *, @, #, $, !)."
    return ""


@csrf_exempt
@require_http_methods(["POST"])
def change_password_view(request):
    """
    Permite a cualquier usuario cambiar su contraseña en cualquier momento,
    tanto desde la pantalla de inicio de sesión como desde dentro del sistema,
    o durante el primer inicio de sesión obligatorio (contraseña por defecto 2026TyM*).
    """
    try:
        raw_body = json.loads(request.body) if request.body else {}
        body = validate_and_sanitize_payload(raw_body) if isinstance(raw_body, dict) else {}

        identity = str(body.get('identity') or request.session.get('active_user_email') or '').strip().lower()
        current_password = str(body.get('current_password') or '')
        new_password = str(body.get('new_password') or '')

        if not identity or not current_password or not new_password:
            return JsonResponse({'error': 'Todos los campos son obligatorios.'}, status=400)

        pwd_error = validate_strong_password(new_password)
        if pwd_error:
            return JsonResponse({'error': pwd_error}, status=400)

        if new_password == "2026TyM*":
            return JsonResponse({'error': 'La nueva contraseña no puede ser igual a la contraseña por defecto (2026TyM*).'}, status=400)

        if new_password == current_password:
            return JsonResponse({'error': 'La nueva contraseña debe ser diferente a la contraseña actual.'}, status=400)

        # Buscar usuario por email (id) o username
        target_record = AppUser.objects.only('id', 'data').filter(id__iexact=identity).first()
        if not target_record:
            for u in AppUser.objects.exclude(id='SYSTEM_METADATA').only('id', 'data'):
                if isinstance(u.data, dict):
                    if u.data.get('email', '').lower() == identity or u.data.get('username', '').lower() == identity:
                        target_record = u
                        break

        if not target_record or not isinstance(target_record.data, dict):
            return JsonResponse({'error': 'Usuario o correo electrónico no encontrado.'}, status=404)

        if target_record.data.get('password') != current_password:
            return JsonResponse({'error': 'La contraseña actual ingresada es incorrecta.'}, status=401)

        updated_data = dict(target_record.data)
        updated_data['password'] = new_password
        updated_data['mustChangePassword'] = False
        target_record.data = updated_data
        target_record.save()

        # Si el usuario tiene sesión activa, rotar su session_id y revocar sesiones antiguas
        active_email = (request.session.get('active_user_email') or '').lower()
        if active_email and active_email == target_record.id.lower():
            register_authenticated_session(request, target_record.id)
            revoke_user_sessions(target_record.id, exclude_session_key=request.session.session_key)
        else:
            revoke_user_sessions(target_record.id)

        return JsonResponse({'success': True, 'user': updated_data})
    except ValueError as ve:
        return JsonResponse({'error': str(ve)}, status=400)
    except Exception as e:
        return JsonResponse({'error': str(e)}, status=500)


@csrf_exempt
@require_http_methods(["POST"])
@require_auth
def revoke_sessions_view(request):
    """
    Permite revocar inmediatamente todas las sesiones activas de un usuario
    ante sospecha de compromiso de credenciales.
    - Un usuario estándar puede revocar todas sus propias sesiones.
    - Un Administrador puede revocar las sesiones de cualquier usuario indicando `email`.
    """
    try:
        body = json.loads(request.body) if request.body else {}
        body = validate_and_sanitize_payload(body) if isinstance(body, dict) else {}
        active_email = request.session.get('active_user_email')
        target_email = str(body.get('email') or active_email).strip().lower()
        include_current = bool(body.get('include_current', False))

        if target_email != active_email.lower():
            active_user = AppUser.objects.only('data').filter(id=active_email).first()
            if not active_user or not isinstance(active_user.data, dict) or active_user.data.get('role') != 'Administrador':
                return JsonResponse({'error': 'Solo un Administrador puede revocar sesiones de otros usuarios.'}, status=403)

        exclude_key = None if (include_current or target_email != active_email.lower()) else request.session.session_key
        revoked_count = revoke_user_sessions(target_email, exclude_session_key=exclude_key)

        if include_current and target_email == active_email.lower():
            invalidate_session(request)

        return JsonResponse({
            'success': True,
            'target_user': target_email,
            'revoked_sessions': revoked_count,
        })
    except ValueError as ve:
        return JsonResponse({'error': str(ve)}, status=400)
    except Exception as e:
        return JsonResponse({'error': str(e)}, status=500)


@require_http_methods(["GET"])
def me_view(request):
    email = request.session.get('active_user_email')
    if not email:
        return JsonResponse({'error': 'No session'}, status=401)
    user = AppUser.objects.only('id', 'data').filter(id=email).first()
    if user:
        payload = {'user': user.data}
        if request.GET.get('include_state') == '1' and not _must_force_password_change(user.data):
            payload['state'] = build_lightweight_init_state(active_email=email)
        return JsonResponse(payload)
    return JsonResponse({'error': 'User not found'}, status=404)


def _decode_json_col(val):
    if isinstance(val, (str, bytes)):
        try:
            return json.loads(val)
        except Exception:
            return val
    return val


def build_lightweight_init_state(active_email: str = "") -> dict:
    """
    Construye el estado inicial completo en formato ultraligero:
    - En PostgreSQL ejecuta 1 sola consulta UNION ALL y reemplaza blobs Base64
      pesados por '__LAZY_IMAGE__' directamente en el motor SQL antes de viajar por red.
    - En SQLite / fallback aplica el mismo recorte ligero sobre ORM.
    """
    active_norm = (active_email or "").strip().lower()
    state = {k: [] for k in MODEL_MAPPING.keys()}
    meta_dict = None

    used_pg_fast_path = False
    if connection.vendor == 'postgresql':
        sql = """
            SELECT 'users' AS k, id,
              CASE
                WHEN id = 'SYSTEM_METADATA' THEN data
                WHEN lower(id) != %s AND jsonb_typeof(data) = 'object' AND length(data->>'photo') > 250
                  THEN jsonb_set(data, '{photo}', '"__LAZY_IMAGE__"'::jsonb)
                ELSE data
              END AS payload
            FROM app_users
            UNION ALL
            SELECT 'products', id,
              CASE
                WHEN jsonb_typeof(data) = 'object' AND length(data->>'photo') > 250
                  THEN jsonb_set(data, '{photo}', '"__LAZY_IMAGE__"'::jsonb)
                ELSE data
              END
            FROM products
            UNION ALL
            SELECT 'warehouses', id, data FROM warehouses
            UNION ALL
            SELECT 'pve', id, data FROM pves
            UNION ALL
            SELECT 'carriers', id, data FROM carriers
            UNION ALL
            SELECT 'sellers', id, data FROM sellers
            UNION ALL
            SELECT 'ingresos', id, data FROM ingresos
            UNION ALL
            SELECT 'salidas', id,
              CASE
                WHEN jsonb_typeof(data) = 'object' AND length(data->>'carrierGuide') > 200
                  THEN jsonb_set(data, '{carrierGuide}', '"__LAZY_IMAGE__"'::jsonb)
                ELSE data
              END
            FROM salidas
            UNION ALL
            SELECT 'traslados', id, data FROM traslados
            UNION ALL
            SELECT 'reservas', id,
              CASE
                WHEN jsonb_typeof(data) = 'object' AND length(data->>'receipt') > 200
                  THEN jsonb_set(data, '{receipt}', '"__LAZY_IMAGE__"'::jsonb)
                ELSE data
              END
            FROM reservas
            UNION ALL
            SELECT 'facturacion', id, data FROM facturas
            UNION ALL
            SELECT 'garantias', id,
              CASE
                WHEN jsonb_typeof(data) = 'object'
                     AND jsonb_typeof(data->'evidence') = 'object'
                     AND length(data->'evidence'->>'data') > 200
                  THEN jsonb_set(data, '{evidence,data}', '"__LAZY_IMAGE__"'::jsonb)
                ELSE data
              END
            FROM garantias
        """
        try:
            with connection.cursor() as cursor:
                cursor.execute(sql, [active_norm])
                for k, row_id, raw_payload in cursor.fetchall():
                    decoded = _decode_json_col(raw_payload)
                    if k == 'users' and row_id == 'SYSTEM_METADATA':
                        if isinstance(decoded, dict):
                            meta_dict = decoded
                    elif k in state:
                        state[k].append(decoded)
            used_pg_fast_path = True
        except Exception:
            state = {k: [] for k in MODEL_MAPPING.keys()}
            meta_dict = None
            used_pg_fast_path = False

    if not used_pg_fast_path:
        for state_key, model_class in MODEL_MAPPING.items():
            if model_class == AppUser:
                records = []
                for uid, r in model_class.objects.only('id', 'data').values_list('id', 'data'):
                    if uid == 'SYSTEM_METADATA':
                        if isinstance(r, dict):
                            meta_dict = r
                        continue
                    if isinstance(r, dict) and str(uid or '').lower() != active_norm and r.get('photo') and len(str(r['photo'])) > 250:
                        r_copy = dict(r)
                        r_copy['photo'] = '__LAZY_IMAGE__'
                        records.append(r_copy)
                    else:
                        records.append(r)
                state[state_key] = records
            elif state_key == 'products':
                records = []
                for r in model_class.objects.only('data').values_list('data', flat=True).iterator(chunk_size=500):
                    if isinstance(r, dict) and r.get('photo') and len(str(r['photo'])) > 250:
                        r_copy = dict(r)
                        r_copy['photo'] = '__LAZY_IMAGE__'
                        records.append(r_copy)
                    else:
                        records.append(r)
                state[state_key] = records
            elif state_key in ('salidas', 'reservas', 'garantias'):
                raw_records = model_class.objects.only('data').values_list('data', flat=True).iterator(chunk_size=500)
                records = []
                for r in raw_records:
                    if isinstance(r, dict):
                        r_copy = dict(r)
                        if state_key == 'salidas' and r_copy.get('carrierGuide') and len(str(r_copy['carrierGuide'])) > 200:
                            r_copy['carrierGuide'] = '__LAZY_IMAGE__'
                        elif state_key == 'reservas' and r_copy.get('receipt') and len(str(r_copy['receipt'])) > 200:
                            r_copy['receipt'] = '__LAZY_IMAGE__'
                        elif state_key == 'garantias' and isinstance(r_copy.get('evidence'), dict) and r_copy['evidence'].get('data'):
                            r_copy['evidence'] = {'name': r_copy['evidence'].get('name', 'evidencia'), 'data': '__LAZY_IMAGE__'}
                        records.append(r_copy)
                    else:
                        records.append(r)
                state[state_key] = records
            else:
                state[state_key] = list(model_class.objects.only('data').values_list('data', flat=True))

    if meta_dict and isinstance(meta_dict, dict):
        for extra_key, extra_value in meta_dict.items():
            if extra_key != 'activeUser':
                state[extra_key] = extra_value
    else:
        state['backup'] = {"frequency": "Mensual", "time": "02:00", "emails": ""}
        state['backupsLog'] = []
        state['pedidosAccesorios'] = []
        state['rotulos'] = []
        state['simulations'] = []
        state['bajaRotacionDias'] = 30

    if 'bajaRotacionDias' not in state or not state['bajaRotacionDias']:
        state['bajaRotacionDias'] = 30

    return state


@require_http_methods(["GET"])
@never_cache
@require_auth
def init_state(request):
    try:
        active_email = request.session.get('active_user_email') or ''
        return JsonResponse(build_lightweight_init_state(active_email=active_email))
    except Exception as e:
        return JsonResponse({'error': str(e)}, status=500)


@require_http_methods(["GET"])
@require_auth
def photos_map_view(request):
    """
    Devuelve en segundo plano únicamente las miniaturas/fotos Base64 de productos y usuarios
    para no bloquear el inicio de sesión.
    """
    try:
        prod_photos = {}
        user_photos = {}

        if connection.vendor == 'postgresql':
            sql = """
                SELECT 'p', COALESCE(NULLIF(data->>'sku', ''), id), data->>'photo'
                FROM products
                WHERE jsonb_typeof(data) = 'object' AND length(data->>'photo') > 0
                UNION ALL
                SELECT 'u', COALESCE(NULLIF(data->>'email', ''), id), data->>'photo'
                FROM app_users
                WHERE id != 'SYSTEM_METADATA' AND jsonb_typeof(data) = 'object' AND length(data->>'photo') > 0
            """
            with connection.cursor() as cursor:
                cursor.execute(sql)
                for kind, rec_id, photo_val in cursor.fetchall():
                    if not photo_val:
                        continue
                    if kind == 'p':
                        prod_photos[str(rec_id)] = photo_val
                    else:
                        user_photos[str(rec_id)] = photo_val
        else:
            for rec_id, d in Product.objects.only('id', 'data').values_list('id', 'data'):
                if isinstance(d, dict) and d.get('photo'):
                    prod_photos[str(d.get('sku') or rec_id)] = d['photo']
            for rec_id, d in AppUser.objects.exclude(id='SYSTEM_METADATA').only('id', 'data').values_list('id', 'data'):
                if isinstance(d, dict) and d.get('photo'):
                    user_photos[str(d.get('email') or rec_id)] = d['photo']

        return JsonResponse({'products': prod_photos, 'users': user_photos})
    except Exception as e:
        return JsonResponse({'error': str(e)}, status=500)


def _validate_product_uniqueness(new_sku: str, new_barcode: str, exclude_sku: str = "") -> str:
    norm_new_sku = str(new_sku or "").strip().upper()
    norm_barcode = str(new_barcode or "").strip()
    norm_exclude = str(exclude_sku or "").strip().upper()

    for prod_obj in Product.objects.only('id', 'data'):
        rec_id_upper = str(prod_obj.id or "").strip().upper()
        pdata = prod_obj.data if isinstance(prod_obj.data, dict) else {}
        rec_sku_upper = str(pdata.get('sku', '') or prod_obj.id or '').strip().upper()

        if norm_exclude and (rec_id_upper == norm_exclude or rec_sku_upper == norm_exclude):
            continue

        if norm_new_sku and (rec_id_upper == norm_new_sku or rec_sku_upper == norm_new_sku):
            return f"El SKU '{norm_new_sku}' ya pertenece a otro producto registrado."

        rec_barcode = str(pdata.get('barcode', '') or '').strip()
        if norm_barcode and rec_barcode and rec_barcode == norm_barcode:
            other_name = pdata.get('name') or rec_sku_upper
            return f"El código EAN '{norm_barcode}' ya está asignado al producto '{other_name}' ({rec_sku_upper})."

    return ""


@csrf_exempt
@require_http_methods(["POST"])
@require_auth
def update_product_consistent_view(request):
    """
    Actualiza atómicamente un producto existente (permitiendo conservar su propio SKU/EAN
    o cambiarlos si no colisionan con otro producto) y propaga los cambios en todas las
    tablas operativas dependientes respetando la integridad histórica de Facturación.
    """
    try:
        raw_body = json.loads(request.body) if request.body else {}
        body = validate_and_sanitize_payload(raw_body)
        if not isinstance(body, dict):
            return JsonResponse({'error': 'Payload inválido.'}, status=400)

        old_sku = str(body.get('old_sku') or '').strip().upper()
        prod_data = body.get('product')
        if not old_sku or not isinstance(prod_data, dict):
            return JsonResponse({'error': 'Se requiere old_sku y los datos del producto.'}, status=400)

        new_sku = str(prod_data.get('sku') or '').strip().upper()
        new_barcode = str(prod_data.get('barcode') or '').strip()
        new_name = str(prod_data.get('name') or '').strip()
        new_category = str(prod_data.get('category') or '').strip()

        if not new_sku or not new_name:
            return JsonResponse({'error': 'SKU y Nombre son obligatorios.'}, status=400)

        prod_data['sku'] = new_sku
        prod_data['barcode'] = new_barcode
        prod_data['name'] = new_name

        with transaction.atomic():
            dup_err = _validate_product_uniqueness(new_sku, new_barcode, exclude_sku=old_sku)
            if dup_err:
                return JsonResponse({'error': dup_err}, status=400)

            existing_prod = Product.objects.filter(id__iexact=old_sku).first()
            old_data = existing_prod.data if (existing_prod and isinstance(existing_prod.data, dict)) else {}
            old_barcode = str(old_data.get('barcode') or '').strip()
            old_name = str(old_data.get('name') or '').strip()

            # Preservar atributos complementarios (ej. precio/garantía de Información Productos y foto diferida)
            if prod_data.get('photo') == '__LAZY_IMAGE__':
                prod_data['photo'] = old_data.get('photo', '')
            merged_prod = dict(old_data)
            merged_prod.update(prod_data)

            if existing_prod and str(existing_prod.id) != new_sku:
                existing_prod.delete()

            Product.objects.update_or_create(
                id=new_sku,
                defaults={'data': merged_prod}
            )

            # 1. Propagar en Ingreso, Salida y Traslado (stock, seriales y reportes operativos)
            for mov_model in (Ingreso, Salida, Traslado):
                for mov_obj in mov_model.objects.all():
                    mdata = mov_obj.data
                    if not isinstance(mdata, dict):
                        continue
                    changed = False
                    items = mdata.get('items')
                    if isinstance(items, list):
                        for it in items:
                            if isinstance(it, dict) and str(it.get('sku') or '').strip().upper() == old_sku:
                                if it.get('sku') != new_sku:
                                    it['sku'] = new_sku
                                    changed = True
                                if it.get('name') != new_name:
                                    it['name'] = new_name
                                    changed = True
                                if new_category and it.get('category') != new_category:
                                    it['category'] = new_category
                                    changed = True

                    # En Salida, si cambió el EAN de un producto T&M reflejado en doc.ean
                    if mov_model is Salida and old_barcode and new_barcode and old_barcode != new_barcode:
                        ean_str = str(mdata.get('ean') or '')
                        if old_barcode in ean_str:
                            parts = [p.strip() for p in ean_str.split(',')]
                            new_parts = [new_barcode if p == old_barcode else p for p in parts]
                            updated_ean = ", ".join(new_parts)
                            if updated_ean != ean_str:
                                mdata['ean'] = updated_ean
                                changed = True

                    if changed:
                        mov_obj.data = mdata
                        mov_obj.save()

            # 2. Propagar en Reservas
            for res_obj in Reserva.objects.all():
                rdata = res_obj.data
                if not isinstance(rdata, dict):
                    continue
                changed = False
                if str(rdata.get('sku') or '').strip().upper() == old_sku:
                    if rdata.get('sku') != new_sku:
                        rdata['sku'] = new_sku
                        changed = True
                    if new_category != 'ME' and old_barcode and rdata.get('shipEan') == old_barcode and new_barcode != old_barcode:
                        rdata['shipEan'] = new_barcode
                        changed = True
                if changed:
                    res_obj.data = rdata
                    res_obj.save()

            # 3. Propagar en Garantías (producto principal y piezas Accesorios ME)
            for gar_obj in Garantia.objects.all():
                gdata = gar_obj.data
                if not isinstance(gdata, dict):
                    continue
                changed = False
                if str(gdata.get('sku') or '').strip().upper() == old_sku:
                    if gdata.get('sku') != new_sku:
                        gdata['sku'] = new_sku
                        changed = True
                    if gdata.get('type') == 'tym' and old_barcode and gdata.get('ean') == old_barcode and new_barcode != old_barcode:
                        gdata['ean'] = new_barcode
                        changed = True

                pieces = gdata.get('pieces')
                if isinstance(pieces, list):
                    piece_changed = False
                    for pc in pieces:
                        if isinstance(pc, dict) and str(pc.get('pieceSku') or '').strip().upper() == old_sku:
                            if pc.get('pieceSku') != new_sku:
                                pc['pieceSku'] = new_sku
                                piece_changed = True
                    if piece_changed or (old_name != new_name and any(isinstance(pc, dict) and str(pc.get('pieceSku') or '').strip().upper() == new_sku for pc in pieces)):
                        old_tag = f"[{old_sku} - {old_name}]"
                        new_tag = f"[{new_sku} - {new_name}]"
                        obs_txt = str(gdata.get('observaciones') or '')
                        if old_tag in obs_txt:
                            gdata['observaciones'] = obs_txt.replace(old_tag, new_tag)
                        changed = True

                if changed:
                    gar_obj.data = gdata
                    gar_obj.save()

            # 4. Propagar en SYSTEM_METADATA (pedidosAccesorios, rotulos, simulations)
            meta_obj = AppUser.objects.filter(id='SYSTEM_METADATA').first()
            if meta_obj and isinstance(meta_obj.data, dict):
                meta = dict(meta_obj.data)
                meta_changed = False

                for ped in (meta.get('pedidosAccesorios') or []):
                    if isinstance(ped, dict) and isinstance(ped.get('items'), list):
                        for pit in ped['items']:
                            if not isinstance(pit, dict):
                                continue
                            if str(pit.get('accesorioSku') or '').strip().upper() == old_sku and pit.get('accesorioSku') != new_sku:
                                pit['accesorioSku'] = new_sku
                                meta_changed = True
                            if str(pit.get('garantiasSku') or '').strip().upper() == old_sku:
                                if pit.get('garantiasSku') != new_sku:
                                    pit['garantiasSku'] = new_sku
                                    meta_changed = True
                                if old_barcode and pit.get('garantiasEan') == old_barcode and new_barcode != old_barcode:
                                    pit['garantiasEan'] = new_barcode
                                    meta_changed = True

                for rot in (meta.get('rotulos') or []):
                    if isinstance(rot, dict) and str(rot.get('sku') or '').strip().upper() == old_sku:
                        if rot.get('sku') != new_sku or rot.get('prodName') != new_name:
                            rot['sku'] = new_sku
                            rot['prodName'] = new_name
                            meta_changed = True

                for sim in (meta.get('simulations') or []):
                    if isinstance(sim, dict) and isinstance(sim.get('items'), list):
                        for sit in sim['items']:
                            if isinstance(sit, dict) and str(sit.get('sku') or '').strip().upper() == old_sku:
                                if sit.get('sku') != new_sku or sit.get('name') != new_name:
                                    sit['sku'] = new_sku
                                    sit['name'] = new_name
                                    meta_changed = True

                if meta_changed:
                    meta_obj.data = meta
                    meta_obj.save()

        return JsonResponse({'success': True, 'product': merged_prod})
    except ValueError as ve:
        return JsonResponse({'error': str(ve)}, status=400)
    except Exception as e:
        return JsonResponse({'error': str(e)}, status=500)


def _is_active_user_admin(request) -> bool:
    active_email = request.session.get('active_user_email')
    if not active_email:
        return False
    active_user = AppUser.objects.only('data').filter(id=active_email).first()
    return bool(
        active_user
        and isinstance(active_user.data, dict)
        and active_user.data.get('role') == 'Administrador'
    )


@require_http_methods(["GET"])
@never_cache
@require_auth
def search_documentos_view(request):
    """
    Endpoint de filtrado para el módulo Documentos Creados:
    - Evalúa (nombre_producto ILIKE %q% OR serial ILIKE %q%) agrupado entre paréntesis
      junto con los demás filtros AND (docType, pve, q/folio/cliente, dateFrom, dateTo).
    - Previene documentos duplicados (DISTINCT / EXISTS) cuando varios ítems o seriales coinciden.
    """
    try:
        doc_type = sanitize_scalar(request.GET.get('docType') or 'Todos')
        product_or_serial_q = sanitize_scalar(
            request.GET.get('productOrSerial')
            or request.GET.get('product')
            or ''
        )
        identity_q = sanitize_scalar(request.GET.get('q') or '')
        date_from = sanitize_scalar(request.GET.get('dateFrom') or '')
        date_to = sanitize_scalar(request.GET.get('dateTo') or '')

        pves_param = request.GET.get('pves')
        pves_list = None
        if pves_param is not None:
            raw_pves = sanitize_scalar(pves_param)
            pves_list = [p.strip() for p in raw_pves.split(',') if p.strip()]

        documents = search_created_documents(
            doc_type=doc_type,
            product_or_serial_q=product_or_serial_q,
            identity_q=identity_q,
            pves=pves_list,
            date_from=date_from,
            date_to=date_to,
        )
        return JsonResponse({'count': len(documents), 'documents': documents})
    except (BillingValidationError, ValueError) as ve:
        return JsonResponse({'error': str(ve)}, status=400)
    except Exception as e:
        return JsonResponse({'error': str(e)}, status=500)


@require_http_methods(["GET"])
@never_cache
@require_auth
def stock_summary_view(request):
    """
    Endpoint de consulta consistente para el módulo Stock:
    calcula `total` acumulado según las bodegas y filtros activos, junto con el
    desglose de `stock_fisico` por bodega, soportando ordenamiento y paginación.
    """
    try:
        def _split_csv_param(param_name: str) -> Optional[List[str]]:
            raw_list = request.GET.getlist(param_name)
            if not raw_list:
                return None
            items: List[str] = []
            for entry in raw_list:
                clean_entry = sanitize_scalar(entry)
                for part in str(clean_entry or '').split(','):
                    p_trim = part.strip()
                    if p_trim:
                        items.append(p_trim)
            return items

        categories = _split_csv_param('categories')
        warehouses = _split_csv_param('warehouses')
        products = _split_csv_param('products')
        product_name = sanitize_scalar(request.GET.get('productName') or request.GET.get('q') or '')
        sort_by = sanitize_scalar(request.GET.get('sortBy') or 'producto')
        sort_order = sanitize_scalar(request.GET.get('sortOrder') or 'asc')

        raw_page = request.GET.get('page')
        raw_page_size = request.GET.get('pageSize')
        page_num = int(raw_page) if raw_page not in (None, '') else None
        page_size_num = int(raw_page_size) if raw_page_size not in (None, '') else None

        summary = query_stock_table_summary(
            categories=categories,
            warehouses=warehouses,
            products=products,
            product_name=product_name,
            sort_by=sort_by,
            sort_order=sort_order,
            page=page_num,
            page_size=page_size_num,
        )
        return JsonResponse(summary)
    except (BillingValidationError, ValueError) as ve:
        return JsonResponse({'error': str(ve)}, status=400)
    except Exception as e:
        return JsonResponse({'error': str(e)}, status=500)


@require_http_methods(["GET"])
@never_cache
@require_auth
def facturacion_next_preview_view(request):
    try:
        doc_type = request.GET.get('docType') or 'Cotización'
        preview = get_next_consecutive_preview(doc_type)
        return JsonResponse(preview)
    except (BillingValidationError, ValueError) as ve:
        return JsonResponse({'error': str(ve)}, status=400)
    except Exception as e:
        return JsonResponse({'error': str(e)}, status=500)


@csrf_exempt
@require_http_methods(["POST"])
@require_auth
def create_factura_atomic_view(request):
    try:
        raw_body = json.loads(request.body) if request.body else {}
        body = validate_and_sanitize_payload(raw_body)
        active_email = request.session.get('active_user_email') or ''
        result = create_factura_atomic(body, active_user_email=active_email, request=request)
        status_code = 200 if result.get('idempotent_replay') else 201
        return JsonResponse(result, status=status_code)
    except ConcurrencyConflictError as ce:
        return JsonResponse({'error': str(ce)}, status=409)
    except (BillingValidationError, ValueError) as ve:
        return JsonResponse({'error': str(ve)}, status=400)
    except Exception as e:
        return JsonResponse({'error': str(e)}, status=500)


@csrf_exempt
@require_http_methods(["POST"])
@require_auth
def create_salida_atomic_view(request):
    try:
        raw_body = json.loads(request.body) if request.body else {}
        body = validate_and_sanitize_payload(raw_body)
        active_email = request.session.get('active_user_email') or ''
        result = create_salida_and_optional_factura_atomic(
            body,
            active_user_email=active_email,
            request=request,
        )
        status_code = 200 if result.get('idempotent_replay') else 201
        return JsonResponse(result, status=status_code)
    except ConcurrencyConflictError as ce:
        return JsonResponse({'error': str(ce)}, status=409)
    except (BillingValidationError, ValueError) as ve:
        return JsonResponse({'error': str(ve)}, status=400)
    except Exception as e:
        return JsonResponse({'error': str(e)}, status=500)


@csrf_exempt
@require_http_methods(["GET", "POST", "PUT", "DELETE"])
@require_auth
def api_resource(request, resource_name, resource_id=None):
    if resource_name not in MODEL_MAPPING:
        return JsonResponse({'error': f'Unknown resource {resource_name}'}, status=404)

    model_class = MODEL_MAPPING[resource_name]
    id_field = ID_FIELDS[resource_name]

    if resource_id:
        resource_id = unquote(resource_id)

    if request.method == "GET":
        if resource_id:
            obj = model_class.objects.only('id', 'data').filter(id=resource_id).first()
            if not obj:
                return JsonResponse({'error': 'Not found'}, status=404)
            return JsonResponse(obj.data, safe=False)
        else:
            records = list(model_class.objects.only('data').values_list('data', flat=True))
            return JsonResponse(records, safe=False)

    elif request.method in ["POST", "PUT"]:
        try:
            raw_data = json.loads(request.body)
            data = validate_and_sanitize_payload(raw_data)

            # Creación atómica directa si se envía POST a /api/facturacion o /api/salidas
            if resource_name == 'facturacion' and request.method == "POST" and not resource_id:
                active_email = request.session.get('active_user_email') or ''
                result = create_factura_atomic(data, active_user_email=active_email, request=request)
                status_code = 200 if result.get('idempotent_replay') else 201
                return JsonResponse(result, status=status_code)

            if resource_name == 'salidas' and request.method == "POST" and not resource_id:
                active_email = request.session.get('active_user_email') or ''
                result = create_salida_and_optional_factura_atomic(data, active_user_email=active_email, request=request)
                status_code = 200 if result.get('idempotent_replay') else 201
                return JsonResponse(result, status=status_code)

            is_explicit_edit = None
            if isinstance(data, dict) and '_isEdit' in data:
                is_explicit_edit = bool(data.pop('_isEdit'))

            if id_field is None:
                obj_id = str(data)
            else:
                if not isinstance(data, dict):
                    return JsonResponse({'error': 'Expected JSON object'}, status=400)
                obj_id = str(data.get(id_field, resource_id))

            if not obj_id or obj_id == 'None':
                return JsonResponse({'error': 'Missing ID'}, status=400)

            original_resource_id = str(resource_id) if resource_id else obj_id

            with transaction.atomic():
                if resource_name == 'products' and isinstance(data, dict):
                    dup_err = _validate_product_uniqueness(
                        obj_id,
                        str(data.get('barcode') or ''),
                        exclude_sku=original_resource_id,
                    )
                    if dup_err:
                        return JsonResponse({'error': dup_err}, status=400)

                if resource_id and str(resource_id) != obj_id:
                    if resource_name in ('facturacion', 'salidas') and not _is_active_user_admin(request):
                        return JsonResponse({'error': 'Solo un Administrador puede modificar este documento'}, status=403)
                    model_class.objects.filter(id=resource_id).delete()
                    resource_id = obj_id
                elif not resource_id:
                    resource_id = obj_id

                existing_obj = model_class.objects.select_for_update().filter(id=resource_id).first()

                if isinstance(data, dict) and resource_name in ('products', 'users', 'salidas', 'reservas', 'garantias'):
                    if existing_obj and isinstance(existing_obj.data, dict):
                        if resource_name in ('products', 'users') and data.get('photo') == '__LAZY_IMAGE__':
                            data['photo'] = existing_obj.data.get('photo', '')
                        elif resource_name == 'salidas' and data.get('carrierGuide') == '__LAZY_IMAGE__':
                            data['carrierGuide'] = existing_obj.data.get('carrierGuide', '')
                        elif resource_name == 'reservas' and data.get('receipt') == '__LAZY_IMAGE__':
                            data['receipt'] = existing_obj.data.get('receipt', '')
                        elif resource_name == 'garantias' and isinstance(data.get('evidence'), dict) and data['evidence'].get('data') == '__LAZY_IMAGE__':
                            data['evidence'] = existing_obj.data.get('evidence')

                if resource_name in ('facturacion', 'salidas') and existing_obj is not None:
                    if is_explicit_edit is False:
                        return JsonResponse({
                            'error': f'El consecutivo {resource_id} ya fue asignado a otro documento. Genere el documento mediante el flujo transaccional.'
                        }, status=409)
                    if not _is_active_user_admin(request):
                        return JsonResponse({'error': 'Solo un Administrador puede modificar este documento'}, status=403)

                # Regla de negocio: No permitir crear Factura De Venta de productos ME / Accesorios ME sin venta asociada (salidaId)
                if resource_name == 'facturacion' and existing_obj is None and isinstance(data, dict):
                    if data.get('docType') == 'Factura De Venta' and not data.get('salidaId'):
                        doc_items = data.get('items') or []
                        if doc_items:
                            me_names = set()
                            for p_data in Product.objects.only('data').values_list('data', flat=True):
                                if isinstance(p_data, dict) and p_data.get('category') in ('ME', 'Accesorios ME'):
                                    me_names.add(str(p_data.get('name', '')).strip().upper())
                            for it in doc_items:
                                if isinstance(it, dict) and str(it.get('desc', '')).strip().upper() in me_names:
                                    return JsonResponse({
                                        'error': 'No se puede generar una Factura de Venta de productos ME o Accesorios ME sin registrar primero la venta en el módulo Ventas.'
                                    }, status=400)

                # Regla simétrica en Salidas: No permitir crear Salida directa de productos ME / Accesorios ME sin facturaId asociada
                if resource_name == 'salidas' and existing_obj is None and isinstance(data, dict):
                    is_xls_import = str(resource_id or '').strip().upper().startswith('SAL-XLS-')
                    is_reserva_dispatch = str(data.get('pve') or '').strip() == 'Reserva'
                    if not is_xls_import and not is_reserva_dispatch and not data.get('facturaId'):
                        sal_items = data.get('items') or []
                        if sal_items:
                            me_skus = set()
                            for pid, p_data in Product.objects.only('id', 'data').values_list('id', 'data'):
                                if isinstance(p_data, dict) and p_data.get('category') in ('ME', 'Accesorios ME'):
                                    me_skus.add(str(p_data.get('sku') or pid or '').strip().upper())
                            for it in sal_items:
                                if isinstance(it, dict):
                                    it_cat = str(it.get('category') or '').strip()
                                    it_sku = str(it.get('sku') or '').strip().upper()
                                    if it_cat in ('ME', 'Accesorios ME') or (it_sku and it_sku in me_skus):
                                        return JsonResponse({
                                            'error': 'Toda salida de productos ME o Accesorios ME debe procesarse junto con su Factura de Venta mediante la transacción atómica.'
                                        }, status=400)

                # Detectar cambio de privilegios o contraseña en usuarios para rotar/revocar sesiones (Anti-Fixation)
                privilege_changed = False
                if resource_name == 'users' and existing_obj and isinstance(existing_obj.data, dict) and isinstance(data, dict):
                    old_role = existing_obj.data.get('role')
                    old_perms = existing_obj.data.get('perms')
                    old_pwd = existing_obj.data.get('password')
                    if (data.get('role') != old_role) or (data.get('perms') != old_perms) or (data.get('password') != old_pwd):
                        privilege_changed = True

                if resource_name in ('ingresos', 'traslados', 'salidas') and isinstance(data, dict):
                    data = validate_inventory_document_mutation(
                        resource_name,
                        resource_id,
                        data,
                        existing_obj=existing_obj,
                        force_server_created_at=(existing_obj is None),
                    )

                if existing_obj is not None:
                    existing_obj.data = data
                    existing_obj.save()
                    if resource_name == 'salidas' and isinstance(data, dict):
                        sync_linked_factura_serials_from_salida(resource_id, data)
                else:
                    created_obj = model_class.objects.create(id=resource_id, data=data)
                    if resource_name == 'facturacion':
                        sync_sequence_floor_if_needed(created_obj.doc_type, created_obj.consecutive_number)
                    elif resource_name == 'salidas':
                        seq_key = (
                            'Salida' if created_obj.series == 'SAL'
                            else ('Salida Excel' if created_obj.series == 'SAL-XLS' else None)
                        )
                        sync_sequence_floor_if_needed(seq_key, created_obj.consecutive_number)

            if privilege_changed:
                active_email = (request.session.get('active_user_email') or '').lower()
                if resource_id.lower() == active_email:
                    register_authenticated_session(request, resource_id)
                    revoke_user_sessions(resource_id, exclude_session_key=request.session.session_key)
                else:
                    revoke_user_sessions(resource_id)

            resp_body = {'success': True, 'id': resource_id}
            if resource_name in ('ingresos', 'traslados') and isinstance(data, dict):
                resp_body['document'] = data
            return JsonResponse(resp_body)
        except ConcurrencyConflictError as ce:
            return JsonResponse({'error': str(ce)}, status=409)
        except IntegrityError:
            return JsonResponse({
                'error': f'Conflicto de unicidad en base de datos para el recurso {resource_name} ({resource_id}).'
            }, status=409)
        except (BillingValidationError, ValueError) as ve:
            return JsonResponse({'error': str(ve)}, status=400)
        except Exception as e:
            return JsonResponse({'error': str(e)}, status=500)

    elif request.method == "DELETE":
        if not resource_id:
            return JsonResponse({'error': 'Missing ID for deletion'}, status=400)
        if resource_name in ('facturacion', 'salidas'):
            if not _is_active_user_admin(request):
                return JsonResponse({'error': 'Solo un Administrador puede eliminar este documento'}, status=403)
        if resource_name == 'users':
            revoke_user_sessions(resource_id)
        try:
            with transaction.atomic():
                if resource_name in ('ingresos', 'traslados', 'salidas'):
                    validate_inventory_document_deletion(resource_name, resource_id)
                model_class.objects.filter(id=resource_id).delete()
            return JsonResponse({'success': True})
        except ConcurrencyConflictError as ce:
            return JsonResponse({'error': str(ce)}, status=409)
        except (BillingValidationError, ValueError) as ve:
            return JsonResponse({'error': str(ve)}, status=400)


@csrf_exempt
@require_http_methods(["POST"])
@require_auth
def sync_metadata(request):
    try:
        raw_state = json.loads(request.body)
        new_state = validate_and_sanitize_payload(raw_state)
        extra_keys = ['backup', 'backupsLog', 'pedidosAccesorios', 'rotulos', 'simulations', 'bajaRotacionDias']
        meta_data = {}
        for key in extra_keys:
            if key in new_state:
                meta_data[key] = new_state[key]

        existing_meta = AppUser.objects.only('data').filter(id='SYSTEM_METADATA').first()
        if existing_meta and isinstance(existing_meta.data, dict):
            for key in extra_keys:
                if key in existing_meta.data and (key not in meta_data or meta_data[key] is None):
                    meta_data[key] = existing_meta.data[key]

        AppUser.objects.update_or_create(
            id='SYSTEM_METADATA',
            defaults={'data': meta_data}
        )
        return JsonResponse({'success': True})
    except ValueError as ve:
        return JsonResponse({'error': str(ve)}, status=400)
    except Exception as e:
        return JsonResponse({'error': str(e)}, status=500)


@csrf_exempt
@require_http_methods(["POST"])
@require_auth
def sync_state(request):
    return JsonResponse({'success': True, 'message': 'Endpoint deprecado. Use APIs granulares.'})


class ProductListCreateView(generics.ListCreateAPIView):
    queryset = Product.objects.only('id', 'data', 'sucursal_id', 'sku', 'created_at').all()
    serializer_class = ProductSerializer