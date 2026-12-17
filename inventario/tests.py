import base64
import json
import threading
import uuid
from concurrent.futures import ThreadPoolExecutor
from io import StringIO
from django.core.cache import cache
from django.core.management import call_command
from django.db import IntegrityError, connections
from django.test import TestCase, TransactionTestCase, Client
from core.security import register_authenticated_session
from .models import (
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
)
from .services import (
    _build_pg_documents_search_sql,
    _compute_live_stock_and_serials,
)


class SalidaCarrierGuidePdfTests(TestCase):
    def setUp(self):
        cache.clear()
        self.client = Client()
        AppUser.objects.create(
            id="admin@inventario.com",
            data={
                "email": "admin@inventario.com",
                "username": "ADMIN",
                "password": "StrongPassword2026!",
                "name": "Admin",
                "role": "Administrador",
                "perms": [],
            },
        )
        login_res = self.client.post(
            "/api/auth/login",
            data=json.dumps({"email": "admin@inventario.com", "password": "StrongPassword2026!"}),
            content_type="application/json",
        )
        self.assertEqual(login_res.status_code, 200)

    def _build_pdf_data_url(self, target_bytes: int = 1024) -> str:
        raw_pdf = b"%PDF-1.4\n1 0 obj<<>>endobj\n" + (b"0" * max(0, target_bytes - 36)) + b"\n%%EOF\n"
        b64 = base64.b64encode(raw_pdf).decode("ascii")
        return f"data:application/pdf;base64,{b64}"

    def test_put_salida_with_large_pdf_carrier_guide_and_lazy_hydration(self):
        # > 3 MB PDF para verificar DATA_UPLOAD_MAX_MEMORY_SIZE > 2.5MB default de Django
        pdf_data_url = self._build_pdf_data_url(3 * 1024 * 1024 + 256 * 1024)
        salida_payload = {
            "id": "SAL-0001",
            "date": "2026-12-05",
            "warehouse": "Bodega Principal",
            "pve": "Punto de Venta",
            "items": [{"sku": "SKU-001", "name": "Producto Demo", "category": "T&M", "qty": 1, "price": 50000}],
            "client": "Nombre: JUAN PEREZ | Cédula: 123456 | Contacto: 3001234567",
            "carrier": "Servientrega",
            "carrierGuide": pdf_data_url,
            "carrierGuideName": "guia_servientrega_0001.pdf",
            "shippingCost": 15000,
            "seller": "Vendedor 1",
            "channel": "WhatsApp",
            "mastershop": "No",
            "facturaElectronica": "No",
            "ean": "7701234567890",
            "notes": "",
            "ventaNum": "",
        }

        put_res = self.client.put(
            "/api/salidas/SAL-0001",
            data=json.dumps(salida_payload),
            content_type="application/json",
        )
        self.assertEqual(put_res.status_code, 200)

        # 1. init-state debe retornar __LAZY_IMAGE__ para no penalizar carga inicial, preservando carrierGuideName
        init_res = self.client.get("/api/init-state")
        self.assertEqual(init_res.status_code, 200)
        salidas_init = init_res.json().get("salidas", [])
        self.assertEqual(len(salidas_init), 1)
        self.assertEqual(salidas_init[0]["carrierGuide"], "__LAZY_IMAGE__")
        self.assertEqual(salidas_init[0]["carrierGuideName"], "guia_servientrega_0001.pdf")

        # 2. GET individual debe retornar el PDF completo en Base64
        detail_res = self.client.get("/api/salidas/SAL-0001")
        self.assertEqual(detail_res.status_code, 200)
        detail_data = detail_res.json()
        self.assertEqual(detail_data["carrierGuide"], pdf_data_url)
        self.assertEqual(detail_data["carrierGuideName"], "guia_servientrega_0001.pdf")

        # 3. Editar la salida con carrierGuide == "__LAZY_IMAGE__" debe conservar el PDF en BD
        edited_payload = dict(salidas_init[0])
        edited_payload["notes"] = "Observación actualizada"
        edit_res = self.client.put(
            "/api/salidas/SAL-0001",
            data=json.dumps(edited_payload),
            content_type="application/json",
        )
        self.assertEqual(edit_res.status_code, 200)

        saved_obj = Salida.objects.get(id="SAL-0001")
        self.assertEqual(saved_obj.data["carrierGuide"], pdf_data_url)
        self.assertEqual(saved_obj.data["notes"], "Observación actualizada")

    def test_put_salida_with_small_pdf_and_image_compatibility(self):
        small_pdf = self._build_pdf_data_url(300)
        res_pdf = self.client.put(
            "/api/salidas/SAL-0002",
            data=json.dumps({
                "id": "SAL-0002",
                "date": "2026-12-05",
                "warehouse": "Bodega Principal",
                "pve": "Punto de Venta",
                "items": [],
                "carrier": "Interrapidisimo",
                "carrierGuide": small_pdf,
                "carrierGuideName": "soporte.pdf",
            }),
            content_type="application/json",
        )
        self.assertEqual(res_pdf.status_code, 200)

        img_b64 = "data:image/jpeg;base64," + ("A" * 400)
        res_img = self.client.put(
            "/api/salidas/SAL-0003",
            data=json.dumps({
                "id": "SAL-0003",
                "date": "2026-12-05",
                "warehouse": "Bodega Principal",
                "pve": "Punto de Venta",
                "items": [],
                "carrier": "Coordinadora",
                "carrierGuide": img_b64,
                "carrierGuideName": "guia.jpg",
            }),
            content_type="application/json",
        )
        self.assertEqual(res_img.status_code, 200)

    def test_csp_allows_blob_pdf_preview_frames(self):
        res = self.client.get("/")
        csp = res.headers.get("Content-Security-Policy", "")
        self.assertIn("frame-src 'self' blob: data:", csp)
        self.assertIn("object-src 'self' blob: data:", csp)


class BillingIdempotencySchemaAndInventoryTests(TestCase):
    def setUp(self):
        cache.clear()
        self.admin_client = Client(REMOTE_ADDR="10.10.0.1")
        self.seller1_client = Client(REMOTE_ADDR="10.10.0.2")
        self.seller2_client = Client(REMOTE_ADDR="10.10.0.3")

        users = [
            ("admin@inventario.com", "ADMIN", "Administrador"),
            ("ventas1@inventario.com", "VENTAS1", "Ventas"),
            ("ventas2@inventario.com", "VENTAS2", "Ventas"),
        ]
        for email, uname, role in users:
            AppUser.objects.create(
                id=email,
                data={
                    "email": email,
                    "username": uname,
                    "password": "StrongPassword2026!",
                    "name": uname,
                    "role": role,
                    "perms": [],
                },
            )

        for cli, email in (
            (self.admin_client, "admin@inventario.com"),
            (self.seller1_client, "ventas1@inventario.com"),
            (self.seller2_client, "ventas2@inventario.com"),
        ):
            res = cli.post(
                "/api/auth/login",
                data=json.dumps({"email": email, "password": "StrongPassword2026!"}),
                content_type="application/json",
            )
            self.assertEqual(res.status_code, 200)

        # Semilla de productos e ingreso de inventario
        Product.objects.create(
            id="SKU-TM-01",
            data={"sku": "SKU-TM-01", "name": "Baston Ortopedico", "category": "T&M", "barcode": "7700001"},
        )
        Product.objects.create(
            id="SKU-ME-01",
            data={"sku": "SKU-ME-01", "name": "Silla Electrica Pro", "category": "ME", "barcode": "7700002"},
        )
        Ingreso.objects.create(
            id="ING-0001",
            data={
                "id": "ING-0001",
                "date": "2026-12-10",
                "warehouse": "Bodega Principal",
                "condition": "Bueno",
                "items": [
                    {"sku": "SKU-TM-01", "name": "Baston Ortopedico", "category": "T&M", "qty": 5},
                    {
                        "sku": "SKU-ME-01",
                        "name": "Silla Electrica Pro",
                        "category": "ME",
                        "qty": 2,
                        "serials": ["SN-ME-101", "SN-ME-102"],
                    },
                ],
            },
        )

    def _sample_doc(self, doc_type="Cotización", client_name="CLIENTE UNO", nit="900111222", prod_desc="BASTON ORTOPEDICO"):
        return {
            "date": "2026-12-14",
            "docType": doc_type,
            "client": client_name,
            "nit": nit,
            "direccion": "CALLE 10 # 20-30",
            "telefono": "3001234567",
            "departamento": "Antioquia",
            "ciudad": "Medellín",
            "correo": "cliente@empresa.com",
            "observaciones": "",
            "items": [
                {"rowType": "catalog", "qty": 2, "desc": prod_desc, "unitPrice": 80000, "discount": 5000}
            ],
        }

    def test_idempotency_prevents_duplicate_billing_documents_on_repeated_clicks(self):
        idem_key = str(uuid.uuid4())
        payload = {
            "idempotency_key": idem_key,
            "document": self._sample_doc("Cotización", "EMPRESA ALFA SAS", "901000111"),
        }

        res1 = self.seller1_client.post(
            "/api/facturacion/create",
            data=json.dumps(payload),
            content_type="application/json",
        )
        self.assertEqual(res1.status_code, 201)
        data1 = res1.json()
        self.assertEqual(data1["id"], "COT-1001")
        self.assertFalse(data1["idempotent_replay"])

        # Reintento / doble clic con la misma idempotency_key NO crea COT-1002
        res2 = self.seller1_client.post(
            "/api/facturacion/create",
            data=json.dumps(payload),
            content_type="application/json",
        )
        self.assertEqual(res2.status_code, 200)
        data2 = res2.json()
        self.assertEqual(data2["id"], "COT-1001")
        self.assertTrue(data2["idempotent_replay"])
        self.assertEqual(Factura.objects.count(), 1)

        # Reutilizar la misma idempotency_key para un cliente distinto es rechazado con 409
        conflicting_payload = {
            "idempotency_key": idem_key,
            "document": self._sample_doc("Cotización", "EMPRESA BETA SAS", "901999888"),
        }
        res_conflict = self.seller1_client.post(
            "/api/facturacion/create",
            data=json.dumps(conflicting_payload),
            content_type="application/json",
        )
        self.assertEqual(res_conflict.status_code, 409)
        self.assertEqual(Factura.objects.count(), 1)

    def test_independent_sequences_for_cotizacion_prefactura_and_factura_and_user_isolation(self):
        r_cot1 = self.seller1_client.post(
            "/api/facturacion/create",
            data=json.dumps({
                "idempotency_key": str(uuid.uuid4()),
                "document": self._sample_doc("Cotización", "CLIENTE A", "111111"),
            }),
            content_type="application/json",
        )
        r_cot2 = self.seller2_client.post(
            "/api/facturacion/create",
            data=json.dumps({
                "idempotency_key": str(uuid.uuid4()),
                "document": self._sample_doc("Cotización", "CLIENTE B", "222222"),
            }),
            content_type="application/json",
        )
        r_pre1 = self.seller1_client.post(
            "/api/facturacion/create",
            data=json.dumps({
                "idempotency_key": str(uuid.uuid4()),
                "document": self._sample_doc("Pre-Factura", "CLIENTE C", "333333"),
            }),
            content_type="application/json",
        )
        r_fac1 = self.seller2_client.post(
            "/api/facturacion/create",
            data=json.dumps({
                "idempotency_key": str(uuid.uuid4()),
                "document": self._sample_doc("Factura De Venta", "CLIENTE D", "444444"),
            }),
            content_type="application/json",
        )

        self.assertEqual(r_cot1.json()["id"], "COT-1001")
        self.assertEqual(r_cot2.json()["id"], "COT-1002")
        self.assertEqual(r_pre1.json()["id"], "PRE-1001")
        self.assertEqual(r_fac1.json()["id"], "FAC-1001")

        # Verificar aislamiento estricto de datos y usuario creador entre sesiones
        doc_a = Factura.objects.get(id="COT-1001").data
        doc_b = Factura.objects.get(id="COT-1002").data
        self.assertEqual(doc_a["client"], "CLIENTE A")
        self.assertEqual(doc_a["createdBy"], "ventas1@inventario.com")
        self.assertEqual(doc_b["client"], "CLIENTE B")
        self.assertEqual(doc_b["createdBy"], "ventas2@inventario.com")

        # Endpoint preview retorna el siguiente estimado real desde BD
        prev = self.seller1_client.get("/api/facturacion/next-preview?docType=Cotizaci%C3%B3n")
        self.assertEqual(prev.status_code, 200)
        self.assertEqual(prev.json()["nextId"], "COT-1003")

    def test_database_schema_unique_constraints_block_duplicates(self):
        Factura.objects.create(
            id="COT-1001",
            data={"id": "COT-1001", "docType": "Cotización", "client": "UNO"},
            idempotency_key="idem-fixed-0001",
            salida_ref_id="SAL-0099",
        )

        # 1. Mismo (doc_type, consecutive_number) incluso con padding distinto viola UNIQUE
        with self.assertRaises(IntegrityError):
            with django_atomic_savepoint():
                Factura.objects.create(
                    id="COT-01001",
                    data={"id": "COT-01001", "docType": "Cotización", "client": "DOS"},
                )

        # 2. Mismo idempotency_key viola UNIQUE
        with self.assertRaises(IntegrityError):
            with django_atomic_savepoint():
                Factura.objects.create(
                    id="COT-1002",
                    data={"id": "COT-1002", "docType": "Cotización", "client": "DOS"},
                    idempotency_key="idem-fixed-0001",
                )

        # 3. Misma salida_ref_id viola UNIQUE (una salida no puede facturarse dos veces)
        with self.assertRaises(IntegrityError):
            with django_atomic_savepoint():
                Factura.objects.create(
                    id="FAC-1001",
                    data={"id": "FAC-1001", "docType": "Factura De Venta", "salidaId": "SAL-0099"},
                )

        # 4. Series SAL y SAL-XLS coexisten, pero mismo (series, consecutive_number) viola UNIQUE
        Salida.objects.create(id="SAL-0001", data={"id": "SAL-0001"})
        Salida.objects.create(id="SAL-XLS-0001", data={"id": "SAL-XLS-0001"})
        with self.assertRaises(IntegrityError):
            with django_atomic_savepoint():
                Salida.objects.create(id="SAL-00001", data={"id": "SAL-00001"})

    def test_atomic_me_sale_and_invoice_idempotency_and_stock_rollback(self):
        idem_key = str(uuid.uuid4())
        atomic_payload = {
            "idempotency_key": idem_key,
            "salida": {
                "date": "2026-12-14",
                "warehouse": "Bodega Principal",
                "pve": "Local",
                "items": [
                    {
                        "sku": "SKU-ME-01",
                        "name": "Silla Electrica Pro",
                        "category": "ME",
                        "qty": 1,
                        "price": 3500000,
                        "warehouse": "Bodega Principal",
                        "serials": ["SN-ME-101"],
                    }
                ],
                "client": "Nombre: CARLOS RUIZ | Cédula: 80123456 | Contacto: 3109876543",
                "carrier": "Servientrega",
                "seller": "Vendedor 1",
                "channel": "WhatsApp",
                "ean": "SN-ME-101",
            },
            "factura": self._sample_doc("Factura De Venta", "CARLOS RUIZ", "80123456", "SILLA ELECTRICA PRO"),
        }

        res1 = self.seller1_client.post(
            "/api/salidas/create-atomic",
            data=json.dumps(atomic_payload),
            content_type="application/json",
        )
        self.assertEqual(res1.status_code, 201)
        body1 = res1.json()
        self.assertEqual(body1["salida_id"], "SAL-0001")
        self.assertEqual(body1["factura_id"], "FAC-1001")
        self.assertEqual(body1["salida"]["facturaId"], "FAC-1001")
        self.assertEqual(body1["factura"]["salidaId"], "SAL-0001")

        # Reintento con la misma idempotency_key NO vuelve a descontar inventario ni duplica documentos
        res_retry = self.seller1_client.post(
            "/api/salidas/create-atomic",
            data=json.dumps(atomic_payload),
            content_type="application/json",
        )
        self.assertEqual(res_retry.status_code, 200)
        self.assertTrue(res_retry.json()["idempotent_replay"])
        self.assertEqual(Salida.objects.count(), 1)
        self.assertEqual(Factura.objects.count(), 1)

        # Otro vendedor intenta despachar el MISMO serial SN-ME-101 ya vendido -> 409 y rollback total
        second_attempt_same_serial = {
            "idempotency_key": str(uuid.uuid4()),
            "salida": dict(atomic_payload["salida"]),
            "factura": self._sample_doc("Factura De Venta", "MARIA GOMEZ", "52999111", "SILLA ELECTRICA PRO"),
        }
        res_dup_serial = self.seller2_client.post(
            "/api/salidas/create-atomic",
            data=json.dumps(second_attempt_same_serial),
            content_type="application/json",
        )
        self.assertEqual(res_dup_serial.status_code, 409)
        self.assertEqual(Salida.objects.count(), 1)
        self.assertEqual(Factura.objects.count(), 1)


def django_atomic_savepoint():
    from django.db import transaction
    return transaction.atomic()


class ConcurrentMultiUserBillingTransactionTests(TransactionTestCase):
    def setUp(self):
        cache.clear()
        self.user_emails = [f"vendedor{i}@inventario.com" for i in range(1, 5)]
        for idx, email in enumerate(self.user_emails, start=1):
            AppUser.objects.create(
                id=email,
                data={
                    "email": email,
                    "username": f"VENDEDOR{idx}",
                    "password": "StrongPassword2026!",
                    "name": f"Vendedor {idx}",
                    "role": "Ventas",
                    "perms": [],
                },
            )

        Product.objects.create(
            id="SKU-CONC-01",
            data={"sku": "SKU-CONC-01", "name": "Caminador Plegable", "category": "T&M", "barcode": "7709991"},
        )
        Product.objects.create(
            id="SKU-ME-CONC",
            data={"sku": "SKU-ME-CONC", "name": "Scooter Movilidad", "category": "ME", "barcode": "7709992"},
        )
        Ingreso.objects.create(
            id="ING-0001",
            data={
                "id": "ING-0001",
                "date": "2026-12-14",
                "warehouse": "Bodega Central",
                "condition": "Bueno",
                "items": [
                    {"sku": "SKU-CONC-01", "name": "Caminador Plegable", "category": "T&M", "qty": 10},
                    {
                        "sku": "SKU-ME-CONC",
                        "name": "Scooter Movilidad",
                        "category": "ME",
                        "qty": 1,
                        "serials": ["SN-LAST-UNIT"],
                    },
                ],
            },
        )

    def test_four_users_creating_billing_documents_simultaneously_receive_unique_consecutives(self):
        clients = []
        for idx, email in enumerate(self.user_emails, start=1):
            cli = Client(REMOTE_ADDR=f"10.20.0.{idx}")
            login_res = cli.post(
                "/api/auth/login",
                data=json.dumps({"email": email, "password": "StrongPassword2026!"}),
                content_type="application/json",
            )
            self.assertEqual(login_res.status_code, 200)
            clients.append((idx, email, cli))

        barrier = threading.Barrier(len(clients))

        def worker_create_quote(idx: int, email: str, cli: Client):
            try:
                payload = {
                    "idempotency_key": str(uuid.uuid4()),
                    "document": {
                        "date": "2026-12-14",
                        "docType": "Cotización",
                        "client": f"CLIENTE SIMULTANEO {idx}",
                        "nit": f"90055500{idx}",
                        "direccion": f"CRA {idx} # 10-20",
                        "telefono": f"300000000{idx}",
                        "departamento": "Antioquia",
                        "ciudad": "Medellín",
                        "correo": f"cliente{idx}@test.com",
                        "observaciones": f"CREADO POR {email}",
                        "items": [
                            {
                                "rowType": "catalog",
                                "qty": idx,
                                "desc": "CAMINADOR PLEGABLE",
                                "unitPrice": 120000,
                                "discount": 0,
                            }
                        ],
                    },
                }
                barrier.wait(timeout=10)
                res = cli.post(
                    "/api/facturacion/create",
                    data=json.dumps(payload),
                    content_type="application/json",
                )
                return idx, email, res.status_code, res.json()
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=len(clients)) as pool:
            futures = [
                pool.submit(worker_create_quote, idx, email, cli)
                for idx, email, cli in clients
            ]
            results = [f.result() for f in futures]

        assigned_ids = []
        for idx, email, status_code, body in results:
            self.assertEqual(status_code, 201, msg=f"Fallo en worker {email}: {body}")
            assigned_ids.append(body["id"])
            # Cada respuesta conserva intacto su propio cliente y creador
            self.assertEqual(body["document"]["client"], f"CLIENTE SIMULTANEO {idx}")
            self.assertEqual(body["document"]["createdBy"], email)

        self.assertEqual(sorted(assigned_ids), ["COT-1001", "COT-1002", "COT-1003", "COT-1004"])
        self.assertEqual(Factura.objects.count(), 4)

    def test_two_users_competing_simultaneously_for_last_inventory_unit_never_double_deduct(self):
        pair_emails = self.user_emails[:2]
        clients = []
        for idx, email in enumerate(pair_emails, start=1):
            cli = Client(REMOTE_ADDR=f"10.30.0.{idx}")
            login_res = cli.post(
                "/api/auth/login",
                data=json.dumps({"email": email, "password": "StrongPassword2026!"}),
                content_type="application/json",
            )
            self.assertEqual(login_res.status_code, 200)
            clients.append((idx, email, cli))

        barrier = threading.Barrier(2)

        def worker_sell_last_me_unit(idx: int, email: str, cli: Client):
            try:
                payload = {
                    "idempotency_key": str(uuid.uuid4()),
                    "salida": {
                        "date": "2026-12-14",
                        "warehouse": "Bodega Central",
                        "pve": "Local",
                        "items": [
                            {
                                "sku": "SKU-ME-CONC",
                                "name": "Scooter Movilidad",
                                "category": "ME",
                                "qty": 1,
                                "price": 4200000,
                                "warehouse": "Bodega Central",
                                "serials": ["SN-LAST-UNIT"],
                            }
                        ],
                        "client": f"Nombre: COMPRADOR {idx} | Cédula: 7000{idx} | Contacto: 311000000{idx}",
                        "carrier": "Coordinadora",
                        "seller": f"Vendedor {idx}",
                        "channel": "Local",
                        "ean": "SN-LAST-UNIT",
                    },
                    "factura": {
                        "date": "2026-12-14",
                        "docType": "Factura De Venta",
                        "client": f"COMPRADOR {idx}",
                        "nit": f"7000{idx}",
                        "direccion": "AV 80 # 30-10",
                        "telefono": f"311000000{idx}",
                        "departamento": "Antioquia",
                        "ciudad": "Medellín",
                        "items": [
                            {
                                "rowType": "catalog",
                                "qty": 1,
                                "desc": "SCOOTER MOVILIDAD",
                                "unitPrice": 4200000,
                                "discount": 0,
                            }
                        ],
                    },
                }
                barrier.wait(timeout=10)
                res = cli.post(
                    "/api/salidas/create-atomic",
                    data=json.dumps(payload),
                    content_type="application/json",
                )
                return res.status_code, res.json()
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=2) as pool:
            f1 = pool.submit(worker_sell_last_me_unit, *clients[0])
            f2 = pool.submit(worker_sell_last_me_unit, *clients[1])
            outcomes = [f1.result(), f2.result()]

        statuses = sorted([code for code, _ in outcomes])
        # Exactamente 1 venta se procesa (201) y la otra es rechazada por falta de stock/serial (409)
        self.assertEqual(statuses, [201, 409], msg=f"Resultados inesperados: {outcomes}")
        self.assertEqual(Salida.objects.count(), 1)
        self.assertEqual(Factura.objects.count(), 1)

    def test_two_users_selling_different_me_serials_simultaneously_get_distinct_linked_documents(self):
        Ingreso.objects.create(
            id="ING-0002",
            data={
                "id": "ING-0002",
                "date": "2026-12-14",
                "warehouse": "Bodega Central",
                "condition": "Bueno",
                "items": [
                    {
                        "sku": "SKU-ME-CONC",
                        "name": "Scooter Movilidad",
                        "category": "ME",
                        "qty": 2,
                        "serials": ["SN-PAR-01", "SN-PAR-02"],
                    }
                ],
            },
        )
        pair_emails = self.user_emails[:2]
        clients = []
        for idx, email in enumerate(pair_emails, start=1):
            cli = Client(REMOTE_ADDR=f"10.40.0.{idx}")
            self.assertEqual(
                cli.post(
                    "/api/auth/login",
                    data=json.dumps({"email": email, "password": "StrongPassword2026!"}),
                    content_type="application/json",
                ).status_code,
                200,
            )
            clients.append((idx, email, cli, f"SN-PAR-0{idx}"))

        barrier = threading.Barrier(2)

        def worker_sell_distinct(idx: int, email: str, cli: Client, serial: str):
            try:
                payload = {
                    "idempotency_key": str(uuid.uuid4()),
                    "salida": {
                        "date": "2026-12-14",
                        "warehouse": "Bodega Central",
                        "pve": "Local",
                        "items": [
                            {
                                "sku": "SKU-ME-CONC",
                                "name": "Scooter Movilidad",
                                "category": "ME",
                                "qty": 1,
                                "price": 4500000,
                                "warehouse": "Bodega Central",
                                "serials": [serial],
                            }
                        ],
                        "client": f"Nombre: CLIENTE ME {idx} | Cédula: 8800{idx} | Contacto: 320000000{idx}",
                        "carrier": "Servientrega",
                        "seller": f"Vendedor {idx}",
                        "channel": "WhatsApp",
                        "ean": serial,
                    },
                    "factura": {
                        "date": "2026-12-14",
                        "docType": "Factura De Venta",
                        "client": f"CLIENTE ME {idx}",
                        "nit": f"8800{idx}",
                        "direccion": f"CALLE {idx}0 # 5-10",
                        "telefono": f"320000000{idx}",
                        "departamento": "Antioquia",
                        "ciudad": "Medellín",
                        "items": [
                            {
                                "rowType": "catalog",
                                "qty": 1,
                                "desc": "SCOOTER MOVILIDAD",
                                "unitPrice": 4500000,
                                "discount": 0,
                            }
                        ],
                    },
                }
                barrier.wait(timeout=10)
                res = cli.post(
                    "/api/salidas/create-atomic",
                    data=json.dumps(payload),
                    content_type="application/json",
                )
                return idx, res.status_code, res.json()
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=2) as pool:
            outcomes = [
                f.result()
                for f in (
                    pool.submit(worker_sell_distinct, *clients[0]),
                    pool.submit(worker_sell_distinct, *clients[1]),
                )
            ]

        for idx, code, body in outcomes:
            self.assertEqual(code, 201, msg=f"Fallo venta simultánea {idx}: {body}")
            self.assertEqual(body["factura"]["client"], f"CLIENTE ME {idx}")
            self.assertEqual(body["factura"]["salidaId"], body["salida"]["id"])
            self.assertEqual(body["salida"]["facturaId"], body["factura"]["id"])

        sal_ids = sorted(body["salida_id"] for _, _, body in outcomes)
        fac_ids = sorted(body["factura_id"] for _, _, body in outcomes)
        self.assertEqual(sal_ids, ["SAL-0001", "SAL-0002"])
        self.assertEqual(fac_ids, ["FAC-1001", "FAC-1002"])

    def test_parallel_duplicate_requests_with_same_idempotency_key_create_single_document(self):
        email = self.user_emails[0]
        cli1 = Client(REMOTE_ADDR="10.50.0.1")
        cli2 = Client(REMOTE_ADDR="10.50.0.2")
        for cli in (cli1, cli2):
            self.assertEqual(
                cli.post(
                    "/api/auth/login",
                    data=json.dumps({"email": email, "password": "StrongPassword2026!"}),
                    content_type="application/json",
                ).status_code,
                200,
            )

        shared_idem = str(uuid.uuid4())
        shared_payload = {
            "idempotency_key": shared_idem,
            "document": {
                "date": "2026-12-14",
                "docType": "Pre-Factura",
                "client": "DOBLE ENVIO SIMULTANEO SAS",
                "nit": "901777666",
                "direccion": "CL 50 # 40-10",
                "telefono": "3007776655",
                "departamento": "Antioquia",
                "ciudad": "Itagüí",
                "items": [
                    {"rowType": "catalog", "qty": 1, "desc": "CAMINADOR PLEGABLE", "unitPrice": 150000, "discount": 0}
                ],
            },
        }
        barrier = threading.Barrier(2)

        def send_duplicate(cli: Client):
            try:
                barrier.wait(timeout=10)
                res = cli.post(
                    "/api/facturacion/create",
                    data=json.dumps(shared_payload),
                    content_type="application/json",
                )
                return res.status_code, res.json()
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=2) as pool:
            r1, r2 = [f.result() for f in (pool.submit(send_duplicate, cli1), pool.submit(send_duplicate, cli2))]

        self.assertEqual(sorted([r1[0], r2[0]]), [200, 201])
        self.assertEqual(r1[1]["id"], "PRE-1001")
        self.assertEqual(r2[1]["id"], "PRE-1001")
        self.assertEqual(Factura.objects.count(), 1)

    def test_cross_module_simultaneous_facturacion_and_salidas_me_accesorios_share_unified_fac_sequence(self):
        Product.objects.create(
            id="SKU-ACC-01",
            data={"sku": "SKU-ACC-01", "name": "Bateria Litio Scooter", "category": "Accesorios ME", "barcode": "7709993"},
        )
        Ingreso.objects.create(
            id="ING-0003",
            data={
                "id": "ING-0003",
                "date": "2026-12-14",
                "warehouse": "Bodega Central",
                "condition": "Bueno",
                "items": [
                    {
                        "sku": "SKU-ME-CONC",
                        "name": "Scooter Movilidad",
                        "category": "ME",
                        "qty": 1,
                        "serials": ["SN-CROSS-01"],
                    },
                    {
                        "sku": "SKU-ACC-01",
                        "name": "Bateria Litio Scooter",
                        "category": "Accesorios ME",
                        "qty": 5,
                    },
                ],
            },
        )

        # 3 usuarios autenticados: 1 factura desde módulo Facturación y 2 desde módulo Salidas (ME y Accesorios ME)
        tri_clients = []
        for idx, email in enumerate(self.user_emails[:3], start=1):
            cli = Client(REMOTE_ADDR=f"10.60.0.{idx}")
            self.assertEqual(
                cli.post(
                    "/api/auth/login",
                    data=json.dumps({"email": email, "password": "StrongPassword2026!"}),
                    content_type="application/json",
                ).status_code,
                200,
            )
            tri_clients.append((idx, email, cli))

        barrier = threading.Barrier(3)

        def worker_from_facturacion(idx: int, email: str, cli: Client):
            try:
                payload = {
                    "idempotency_key": str(uuid.uuid4()),
                    "document": {
                        "date": "2026-12-14",
                        "docType": "Factura De Venta",
                        "client": "CLIENTE MODULO FACTURACION",
                        "nit": "900100001",
                        "direccion": "CL 10 # 10-10",
                        "telefono": "3001110001",
                        "departamento": "Antioquia",
                        "ciudad": "Medellín",
                        "items": [
                            {"rowType": "catalog", "qty": 1, "desc": "CAMINADOR PLEGABLE", "unitPrice": 180000, "discount": 0}
                        ],
                    },
                }
                barrier.wait(timeout=10)
                res = cli.post("/api/facturacion/create", data=json.dumps(payload), content_type="application/json")
                return "facturacion", email, res.status_code, res.json()
            finally:
                connections.close_all()

        def worker_from_salidas_me(idx: int, email: str, cli: Client):
            try:
                payload = {
                    "idempotency_key": str(uuid.uuid4()),
                    "salida": {
                        "date": "2026-12-14",
                        "warehouse": "Bodega Central",
                        "pve": "Local",
                        "items": [
                            {
                                "sku": "SKU-ME-CONC",
                                "name": "Scooter Movilidad",
                                "category": "ME",
                                "qty": 1,
                                "price": 4300000,
                                "warehouse": "Bodega Central",
                                "serials": ["SN-CROSS-01"],
                            }
                        ],
                        "client": "Nombre: CLIENTE SALIDAS ME | Cédula: 900100002 | Contacto: 3001110002",
                        "carrier": "Servientrega",
                        "seller": "Vendedor 2",
                        "channel": "WhatsApp",
                        "ean": "SN-CROSS-01",
                    },
                    "factura": {
                        "date": "2026-12-14",
                        "docType": "Factura De Venta",
                        "client": "CLIENTE SALIDAS ME",
                        "nit": "900100002",
                        "direccion": "CL 20 # 20-20",
                        "telefono": "3001110002",
                        "departamento": "Antioquia",
                        "ciudad": "Medellín",
                        "items": [
                            {"rowType": "catalog", "qty": 1, "desc": "SCOOTER MOVILIDAD", "unitPrice": 4300000, "discount": 0}
                        ],
                    },
                }
                barrier.wait(timeout=10)
                res = cli.post("/api/salidas/create-atomic", data=json.dumps(payload), content_type="application/json")
                return "salidas_me", email, res.status_code, res.json()
            finally:
                connections.close_all()

        def worker_from_salidas_accesorios_me(idx: int, email: str, cli: Client):
            try:
                payload = {
                    "idempotency_key": str(uuid.uuid4()),
                    "salida": {
                        "date": "2026-12-14",
                        "warehouse": "Bodega Central",
                        "pve": "Local",
                        "items": [
                            {
                                "sku": "SKU-ACC-01",
                                "name": "Bateria Litio Scooter",
                                "category": "Accesorios ME",
                                "qty": 2,
                                "price": 650000,
                                "warehouse": "Bodega Central",
                                "serials": [],
                            }
                        ],
                        "client": "Nombre: CLIENTE SALIDAS ACCESORIOS | Cédula: 900100003 | Contacto: 3001110003",
                        "carrier": "Coordinadora",
                        "seller": "Vendedor 3",
                        "channel": "Local",
                        "ean": "7709993",
                    },
                    "factura": {
                        "date": "2026-12-14",
                        "docType": "Factura De Venta",
                        "client": "CLIENTE SALIDAS ACCESORIOS",
                        "nit": "900100003",
                        "direccion": "CL 30 # 30-30",
                        "telefono": "3001110003",
                        "departamento": "Antioquia",
                        "ciudad": "Envigado",
                        "items": [
                            {"rowType": "catalog", "qty": 2, "desc": "BATERIA LITIO SCOOTER", "unitPrice": 650000, "discount": 0}
                        ],
                    },
                }
                barrier.wait(timeout=10)
                res = cli.post("/api/salidas/create-atomic", data=json.dumps(payload), content_type="application/json")
                return "salidas_acc", email, res.status_code, res.json()
            finally:
                connections.close_all()

        with ThreadPoolExecutor(max_workers=3) as pool:
            f_fact = pool.submit(worker_from_facturacion, *tri_clients[0])
            f_me = pool.submit(worker_from_salidas_me, *tri_clients[1])
            f_acc = pool.submit(worker_from_salidas_accesorios_me, *tri_clients[2])
            results = [f_fact.result(), f_me.result(), f_acc.result()]

        fac_ids = []
        sal_ids = []
        for origin, email, status_code, body in results:
            self.assertEqual(status_code, 201, msg=f"Error en {origin} ({email}): {body}")
            if origin == "facturacion":
                fac_ids.append(body["id"])
                self.assertEqual(body["document"]["client"], "CLIENTE MODULO FACTURACION")
                self.assertEqual(body["document"]["createdBy"], email)
            elif origin == "salidas_me":
                fac_ids.append(body["factura_id"])
                sal_ids.append(body["salida_id"])
                self.assertEqual(body["factura"]["client"], "CLIENTE SALIDAS ME")
                self.assertEqual(body["factura"]["salidaId"], body["salida_id"])
                self.assertEqual(body["salida"]["facturaId"], body["factura_id"])
            elif origin == "salidas_acc":
                fac_ids.append(body["factura_id"])
                sal_ids.append(body["salida_id"])
                self.assertEqual(body["factura"]["client"], "CLIENTE SALIDAS ACCESORIOS")
                self.assertEqual(body["factura"]["salidaId"], body["salida_id"])
                self.assertEqual(body["salida"]["facturaId"], body["factura_id"])

        # Numeración FAC-xxxx 100% unificada y secuencial entre Facturación y Salidas
        self.assertEqual(sorted(fac_ids), ["FAC-1001", "FAC-1002", "FAC-1003"])
        self.assertEqual(sorted(sal_ids), ["SAL-0001", "SAL-0002"])
        self.assertEqual(Factura.objects.count(), 3)
        self.assertEqual(Salida.objects.count(), 2)

    def test_salidas_enforces_authoritative_db_category_for_accesorios_me_and_prevents_unbilled_stock_deduction(self):
        Product.objects.create(
            id="SKU-ACC-STRICT",
            data={"sku": "SKU-ACC-STRICT", "name": "Cargador Original ME", "category": "Accesorios ME", "barcode": "7708881"},
        )
        Ingreso.objects.create(
            id="ING-0004",
            data={
                "id": "ING-0004",
                "date": "2026-12-14",
                "warehouse": "Bodega Central",
                "condition": "Bueno",
                "items": [{"sku": "SKU-ACC-STRICT", "name": "Cargador Original ME", "category": "Accesorios ME", "qty": 3}],
            },
        )
        cli = Client(REMOTE_ADDR="10.70.0.1")
        cli.post(
            "/api/auth/login",
            data=json.dumps({"email": self.user_emails[0], "password": "StrongPassword2026!"}),
            content_type="application/json",
        )

        # Intento de crear salida de Accesorios ME camuflando category='T&M' sin factura -> bloqueado (400) y 0 descuento
        spoofed_res = cli.post(
            "/api/salidas/create-atomic",
            data=json.dumps({
                "idempotency_key": str(uuid.uuid4()),
                "salida": {
                    "date": "2026-12-14",
                    "warehouse": "Bodega Central",
                    "pve": "Local",
                    "items": [{"sku": "SKU-ACC-STRICT", "category": "T&M", "qty": 2, "price": 200000}],
                },
            }),
            content_type="application/json",
        )
        self.assertEqual(spoofed_res.status_code, 400)
        self.assertEqual(Salida.objects.count(), 0)
        self.assertEqual(Factura.objects.count(), 0)


class StockSerialsSynchronizationTests(TestCase):
    def setUp(self):
        cache.clear()
        self.admin_client = Client(REMOTE_ADDR="10.80.0.1")
        AppUser.objects.create(
            id="admin@inventario.com",
            data={
                "email": "admin@inventario.com",
                "username": "ADMIN",
                "password": "StrongPassword2026!",
                "name": "Admin",
                "role": "Administrador",
                "perms": [],
            },
        )
        login_res = self.admin_client.post(
            "/api/auth/login",
            data=json.dumps({"email": "admin@inventario.com", "password": "StrongPassword2026!"}),
            content_type="application/json",
        )
        self.assertEqual(login_res.status_code, 200)

        Product.objects.create(
            id="ME-SYNC-01",
            data={"sku": "ME-SYNC-01", "name": "Scooter Electrico Pro", "category": "ME", "barcode": "7709991"},
        )

    def _factura_payload(self, qty=1):
        return {
            "date": "2026-12-14",
            "docType": "Factura De Venta",
            "client": "CLIENTE PRUEBA",
            "nit": "900123456",
            "direccion": "CALLE 1 # 2-3",
            "telefono": "3001234567",
            "departamento": "Antioquia",
            "ciudad": "Medellín",
            "correo": "TEST@PRUEBA.COM",
            "observaciones": "",
            "items": [{"rowType": "catalog", "qty": qty, "desc": "SCOOTER ELECTRICO PRO", "unitPrice": 1500000, "discount": 0}],
        }

    def test_damaged_ingreso_excludes_both_stock_and_serials(self):
        Ingreso.objects.create(
            id="ING-0001",
            data={
                "id": "ING-0001",
                "date": "2026-12-10",
                "warehouse": "Bodega Principal",
                "condition": "Nuevo",
                "items": [{"sku": "ME-SYNC-01", "category": "ME", "qty": 3, "serials": ["SN-1", "SN-2", "SN-3"]}],
            },
        )
        Ingreso.objects.create(
            id="ING-0002",
            data={
                "id": "ING-0002",
                "date": "2026-12-11",
                "warehouse": "Bodega Principal",
                "condition": "Dañado",
                "items": [{"sku": "ME-SYNC-01", "category": "ME", "qty": 1, "serials": ["SN-DAMAGED"]}],
            },
        )

        stock, serials = _compute_live_stock_and_serials({"ME-SYNC-01"})
        self.assertEqual(stock["ME-SYNC-01"]["Bodega Principal"], 3)
        self.assertEqual(serials["ME-SYNC-01"]["Bodega Principal"], {"SN-1", "SN-2", "SN-3"})

        # Intentar vender el serial dañado debe rechazarse con 409
        res = self.admin_client.post(
            "/api/salidas/create-atomic",
            data=json.dumps({
                "idempotency_key": str(uuid.uuid4()),
                "salida": {
                    "date": "2026-12-14",
                    "warehouse": "Bodega Principal",
                    "pve": "Local",
                    "items": [{"sku": "ME-SYNC-01", "category": "ME", "qty": 1, "price": 1500000, "serials": ["SN-DAMAGED"]}],
                },
                "factura": self._factura_payload(1),
            }),
            content_type="application/json",
        )
        self.assertEqual(res.status_code, 409)

    def test_me_stock_in_ventas_syncs_with_four_available_serials_despite_legacy_qty_drift(self):
        # Escenario legado: 4 seriales sanos ingresados pero qty desfasado a 3
        Ingreso.objects.create(
            id="ING-0001",
            data={
                "id": "ING-0001",
                "date": "2026-12-10",
                "warehouse": "Bodega Principal",
                "condition": "Nuevo",
                "items": [
                    {"sku": "ME-SYNC-01", "category": "ME", "qty": 3, "serials": ["SN-1", "SN-2", "SN-3", "SN-4"]}
                ],
            },
        )

        stock, serials = _compute_live_stock_and_serials({"ME-SYNC-01"})
        self.assertEqual(len(serials["ME-SYNC-01"]["Bodega Principal"]), 4)
        self.assertEqual(stock["ME-SYNC-01"]["Bodega Principal"], 4)

        # Ventas permite vender las 4 unidades reales porque hay 4 seriales disponibles
        res = self.admin_client.post(
            "/api/salidas/create-atomic",
            data=json.dumps({
                "idempotency_key": str(uuid.uuid4()),
                "salida": {
                    "date": "2026-12-14",
                    "warehouse": "Bodega Principal",
                    "pve": "Local",
                    "items": [
                        {
                            "sku": "ME-SYNC-01",
                            "category": "ME",
                            "qty": 4,
                            "price": 1500000,
                            "serials": ["SN-1", "SN-2", "SN-3", "SN-4"],
                        }
                    ],
                },
                "factura": self._factura_payload(4),
            }),
            content_type="application/json",
        )
        self.assertEqual(res.status_code, 201)
        stock_after, serials_after = _compute_live_stock_and_serials({"ME-SYNC-01"})
        self.assertEqual(stock_after["ME-SYNC-01"]["Bodega Principal"], 0)
        self.assertEqual(serials_after["ME-SYNC-01"]["Bodega Principal"], set())

    def test_chronological_replay_restores_returned_serial_and_handles_chained_transfers(self):
        # 1. Ingreso inicial
        Ingreso.objects.create(
            id="ING-0001",
            data={
                "id": "ING-0001",
                "date": "2026-12-01",
                "createdAt": "2026-12-01T08:00:00Z",
                "warehouse": "Bodega 1",
                "condition": "Nuevo",
                "items": [{"sku": "ME-SYNC-01", "category": "ME", "qty": 2, "serials": ["SN-RET", "SN-CHAIN"]}],
            },
        )
        # 2. Venta de SN-RET el día 2
        Salida.objects.create(
            id="SAL-0001",
            data={
                "id": "SAL-0001",
                "date": "2026-12-02",
                "createdAt": "2026-12-02T10:00:00Z",
                "warehouse": "Bodega 1",
                "pve": "Local",
                "items": [{"sku": "ME-SYNC-01", "category": "ME", "qty": 1, "serials": ["SN-RET"]}],
            },
        )
        # 3. Devolución / reingreso de SN-RET el día 5
        Ingreso.objects.create(
            id="ING-0002",
            data={
                "id": "ING-0002",
                "date": "2026-12-05",
                "createdAt": "2026-12-05T15:00:00Z",
                "warehouse": "Bodega 1",
                "condition": "Devolución",
                "items": [{"sku": "ME-SYNC-01", "category": "ME", "qty": 1, "serials": ["SN-RET"]}],
            },
        )
        # 4. Traslados encadenados insertados en BD en orden inverso (B2->B3 antes que B1->B2)
        Traslado.objects.create(
            id="TRA-0002",
            data={
                "id": "TRA-0002",
                "date": "2026-12-04",
                "createdAt": "2026-12-04T12:00:00Z",
                "originWarehouse": "Bodega 2",
                "destWarehouse": "Bodega 3",
                "items": [{"sku": "ME-SYNC-01", "category": "ME", "qty": 1, "serials": ["SN-CHAIN"]}],
            },
        )
        Traslado.objects.create(
            id="TRA-0001",
            data={
                "id": "TRA-0001",
                "date": "2026-12-03",
                "createdAt": "2026-12-03T12:00:00Z",
                "originWarehouse": "Bodega 1",
                "destWarehouse": "Bodega 2",
                "items": [{"sku": "ME-SYNC-01", "category": "ME", "qty": 1, "serials": ["SN-CHAIN"]}],
            },
        )

        stock, serials = _compute_live_stock_and_serials({"ME-SYNC-01"})
        self.assertEqual(serials["ME-SYNC-01"]["Bodega 1"], {"SN-RET"})
        self.assertEqual(stock["ME-SYNC-01"]["Bodega 1"], 1)
        self.assertEqual(serials["ME-SYNC-01"]["Bodega 2"], set())
        self.assertEqual(stock["ME-SYNC-01"]["Bodega 2"], 0)
        self.assertEqual(serials["ME-SYNC-01"]["Bodega 3"], {"SN-CHAIN"})
        self.assertEqual(stock["ME-SYNC-01"]["Bodega 3"], 1)

    def test_put_and_delete_validations_prevent_qty_serial_drift_and_orphaned_salidas(self):
        # Crear ingreso válido con 2 seriales
        put_ok = self.admin_client.put(
            "/api/ingresos/ING-0010",
            data=json.dumps({
                "id": "ING-0010",
                "date": "2026-12-10",
                "warehouse": "Bodega Principal",
                "condition": "Nuevo",
                "items": [{"sku": "ME-SYNC-01", "category": "ME", "qty": 2, "serials": ["SN-A", "SN-B"]}],
            }),
            content_type="application/json",
        )
        self.assertEqual(put_ok.status_code, 200)

        # Intentar editar ingreso cambiando qty=3 sin agregar serial -> 400
        put_mismatch = self.admin_client.put(
            "/api/ingresos/ING-0010",
            data=json.dumps({
                "id": "ING-0010",
                "date": "2026-12-10",
                "warehouse": "Bodega Principal",
                "condition": "Nuevo",
                "items": [{"sku": "ME-SYNC-01", "category": "ME", "qty": 3, "serials": ["SN-A", "SN-B"]}],
            }),
            content_type="application/json",
        )
        self.assertEqual(put_mismatch.status_code, 400)

        # Intentar crear otro ingreso sano duplicando SN-A ya activo -> 409
        put_dup = self.admin_client.put(
            "/api/ingresos/ING-0011",
            data=json.dumps({
                "id": "ING-0011",
                "date": "2026-12-11",
                "warehouse": "Bodega Principal",
                "condition": "Nuevo",
                "items": [{"sku": "ME-SYNC-01", "category": "ME", "qty": 1, "serials": ["SN-A"]}],
            }),
            content_type="application/json",
        )
        self.assertEqual(put_dup.status_code, 409)

        # Vender SN-A
        sell_res = self.admin_client.post(
            "/api/salidas/create-atomic",
            data=json.dumps({
                "idempotency_key": str(uuid.uuid4()),
                "salida": {
                    "date": "2026-12-12",
                    "warehouse": "Bodega Principal",
                    "pve": "Local",
                    "items": [{"sku": "ME-SYNC-01", "category": "ME", "qty": 1, "price": 1500000, "serials": ["SN-A"]}],
                },
                "factura": self._factura_payload(1),
            }),
            content_type="application/json",
        )
        self.assertEqual(sell_res.status_code, 201)
        sal_id = sell_res.json()["salida_id"]

        # Intentar eliminar ING-0010 mientras SN-A está vendido en SAL -> 409
        del_ing = self.admin_client.delete("/api/ingresos/ING-0010")
        self.assertEqual(del_ing.status_code, 409)

        # Intentar editar ING-0010 marcándolo Dañado mientras SN-A está vendido -> 409
        dmg_ing = self.admin_client.put(
            "/api/ingresos/ING-0010",
            data=json.dumps({
                "id": "ING-0010",
                "date": "2026-12-10",
                "warehouse": "Bodega Principal",
                "condition": "Dañado",
                "items": [{"sku": "ME-SYNC-01", "category": "ME", "qty": 2, "serials": ["SN-A", "SN-B"]}],
            }),
            content_type="application/json",
        )
        self.assertEqual(dmg_ing.status_code, 409)

        # Anular la salida debe devolver SN-A a stock y seriales inmediatamente
        del_sal = self.admin_client.delete(f"/api/salidas/{sal_id}")
        self.assertEqual(del_sal.status_code, 200)
        stock, serials = _compute_live_stock_and_serials({"ME-SYNC-01"})
        self.assertEqual(stock["ME-SYNC-01"]["Bodega Principal"], 2)
        self.assertEqual(serials["ME-SYNC-01"]["Bodega Principal"], {"SN-A", "SN-B"})

    def test_audit_me_stock_command_dry_run_and_apply(self):
        Ingreso.objects.create(
            id="ING-0099",
            data={
                "id": "ING-0099",
                "date": "2026-12-10",
                "warehouse": " Bodega Principal ",
                "condition": "Nuevo",
                "items": [{"sku": "ME-SYNC-01", "category": "ME", "qty": 3, "serials": [" SN-1 ", "SN-2", "SN-3", "SN-4"]}],
            },
        )

        # Dry-run no modifica BD
        out_dry = StringIO()
        call_command("audit_me_stock", stdout=out_dry)
        self.assertIn("DRY-RUN", out_dry.getvalue())
        self.assertEqual(Ingreso.objects.get(id="ING-0099").data["items"][0]["qty"], 3)

        # --apply normaliza espacios y cuadra qty=4
        out_apply = StringIO()
        call_command("audit_me_stock", "--apply", "--sku", "ME-SYNC-01", stdout=out_apply)
        self.assertIn("APLICADO EN BD", out_apply.getvalue())
        refreshed = Ingreso.objects.get(id="ING-0099").data
        self.assertEqual(refreshed["warehouse"], "Bodega Principal")
        self.assertEqual(refreshed["items"][0]["qty"], 4)
        self.assertEqual(refreshed["items"][0]["serials"], ["SN-1", "SN-2", "SN-3", "SN-4"])


class DocumentosCreadosProductOrSerialSearchTests(TestCase):
    def setUp(self):
        cache.clear()
        self.admin_client = Client()
        AppUser.objects.create(
            id="admin@inventario.com",
            data={
                "email": "admin@inventario.com",
                "username": "ADMIN",
                "password": "StrongPassword2026!",
                "name": "Admin",
                "role": "Administrador",
                "perms": [],
            },
        )
        login_res = self.admin_client.post(
            "/api/auth/login",
            data=json.dumps({"email": "admin@inventario.com", "password": "StrongPassword2026!"}),
            content_type="application/json",
        )
        self.assertEqual(login_res.status_code, 200)

        # Catálogo: 2 equipos ME con seriales y 1 producto T&M con código EAN (no serial)
        Product.objects.create(
            id="ME-PAT-01",
            data={
                "sku": "ME-PAT-01",
                "name": "Patinete Eléctrico Pro",
                "category": "ME",
                "barcode": "",
            },
        )
        Product.objects.create(
            id="ME-BICI-02",
            data={
                "sku": "ME-BICI-02",
                "name": "Bicicleta Urbana Litio-Ion",
                "category": "ME",
                "barcode": "",
            },
        )
        Product.objects.create(
            id="TM-CABLE-01",
            data={
                "sku": "TM-CABLE-01",
                "name": "Cable Cargador USB-C",
                "category": "T&M",
                "barcode": "7709988776655",
            },
        )

        # Ingreso con múltiples ítems y múltiples seriales que comparten prefijo SN-PAT-2026
        Ingreso.objects.create(
            id="ING-0001",
            data={
                "id": "ING-0001",
                "date": "2026-12-01",
                "warehouse": "Bodega 1",
                "condition": "Nuevo",
                "items": [
                    {
                        "sku": "ME-PAT-01",
                        "name": "Patinete Eléctrico Pro",
                        "category": "ME",
                        "qty": 3,
                        "serials": ["SN-PAT-2026-001", "SN-PAT-2026-002", "SN-PAT-2026-003"],
                    },
                    {
                        "sku": "ME-BICI-02",
                        "name": "Bicicleta Urbana Litio-Ion",
                        "category": "ME",
                        "qty": 2,
                        "serials": ["SN-PAT-2026-901", "SN-BICI-8842X"],
                    },
                ],
            },
        )
        Ingreso.objects.create(
            id="ING-0002",
            data={
                "id": "ING-0002",
                "date": "2026-12-02",
                "warehouse": "Bodega 1",
                "condition": "Nuevo",
                "items": [
                    {
                        "sku": "TM-CABLE-01",
                        "name": "Cable Cargador USB-C",
                        "category": "T&M",
                        "qty": 10,
                        "serials": [],
                    }
                ],
            },
        )

        # Traslado únicamente del serial SN-PAT-2026-001
        Traslado.objects.create(
            id="TRA-0001",
            data={
                "id": "TRA-0001",
                "date": "2026-12-03",
                "originWarehouse": "Bodega 1",
                "destWarehouse": "Bodega 2",
                "items": [
                    {
                        "sku": "ME-PAT-01",
                        "name": "Patinete Eléctrico Pro",
                        "qty": 1,
                        "serials": ["SN-PAT-2026-001"],
                    }
                ],
            },
        )

        # Venta 1 + Factura 1 atómica para el serial SN-PAT-2026-001 (Cliente Carlos)
        sale1_res = self.admin_client.post(
            "/api/salidas/create-atomic",
            data=json.dumps({
                "idempotency_key": str(uuid.uuid4()),
                "salida": {
                    "date": "2026-12-05",
                    "warehouse": "Bodega 2",
                    "pve": "Local",
                    "client": "Nombre: CARLOS PEREZ | Cédula: 10.102.020 | Contacto: 3001112233",
                    "ean": "SN-PAT-2026-001",
                    "items": [
                        {
                            "sku": "ME-PAT-01",
                            "name": "Patinete Eléctrico Pro",
                            "category": "ME",
                            "qty": 1,
                            "price": 1800000,
                            "serials": ["SN-PAT-2026-001"],
                        }
                    ],
                },
                "factura": {
                    "date": "2026-12-05",
                    "docType": "Factura De Venta",
                    "client": "CARLOS PEREZ",
                    "nit": "10.102.020",
                    "telefono": "3001112233",
                    "direccion": "CALLE 10 # 20-30",
                    "departamento": "Antioquia",
                    "ciudad": "Medellín",
                    "observaciones": "SERIALES / EAN: SN-PAT-2026-001",
                    "items": [
                        {
                            "rowType": "catalog",
                            "sku": "ME-PAT-01",
                            "qty": 1,
                            "desc": "PATINETE ELÉCTRICO PRO",
                            "unitPrice": 1800000,
                            "discount": 0,
                            "serials": ["SN-PAT-2026-001"],
                        }
                    ],
                },
            }),
            content_type="application/json",
        )
        self.assertEqual(sale1_res.status_code, 201)
        self.sal1_id = sale1_res.json()["salida_id"]
        self.fac1_id = sale1_res.json()["factura_id"]

        # Venta 2 + Factura 2 atómica del MISMO producto ME-PAT-01 pero con OTRO serial (SN-PAT-2026-002, Cliente Ana)
        sale2_res = self.admin_client.post(
            "/api/salidas/create-atomic",
            data=json.dumps({
                "idempotency_key": str(uuid.uuid4()),
                "salida": {
                    "date": "2026-12-06",
                    "warehouse": "Bodega 1",
                    "pve": "Mercado Libre Flex",
                    "ventaNum": "ML-99001",
                    "client": "Nombre: ANA GOMEZ | Cédula: 43.555.666 | Contacto: 3109998877",
                    "ean": "SN-PAT-2026-002",
                    "items": [
                        {
                            "sku": "ME-PAT-01",
                            "name": "Patinete Eléctrico Pro",
                            "category": "ME",
                            "qty": 1,
                            "price": 1850000,
                            "serials": ["SN-PAT-2026-002"],
                        }
                    ],
                },
                "factura": {
                    "date": "2026-12-06",
                    "docType": "Factura De Venta",
                    "client": "ANA GOMEZ",
                    "nit": "43.555.666",
                    "telefono": "3109998877",
                    "direccion": "CRA 50 # 10-15",
                    "departamento": "Antioquia",
                    "ciudad": "Envigado",
                    "observaciones": "SERIALES / EAN: SN-PAT-2026-002",
                    "items": [
                        {
                            "rowType": "catalog",
                            "sku": "ME-PAT-01",
                            "qty": 1,
                            "desc": "PATINETE ELÉCTRICO PRO",
                            "unitPrice": 1850000,
                            "discount": 0,
                            "serials": ["SN-PAT-2026-002"],
                        }
                    ],
                },
            }),
            content_type="application/json",
        )
        self.assertEqual(sale2_res.status_code, 201)
        self.sal2_id = sale2_res.json()["salida_id"]
        self.fac2_id = sale2_res.json()["factura_id"]

        # Cotización del mismo producto (sin serial facturado)
        cot_res = self.admin_client.post(
            "/api/facturacion/create",
            data=json.dumps({
                "idempotency_key": str(uuid.uuid4()),
                "document": {
                    "date": "2026-12-07",
                    "docType": "Cotización",
                    "client": "EMPRESA DEMO",
                    "nit": "900123456",
                    "items": [
                        {
                            "rowType": "catalog",
                            "qty": 1,
                            "desc": "PATINETE ELÉCTRICO PRO",
                            "unitPrice": 1900000,
                            "discount": 0,
                        }
                    ],
                },
            }),
            content_type="application/json",
        )
        self.assertEqual(cot_res.status_code, 201)
        self.cot_id = cot_res.json()["id"]

        # Reserva enviada ME (con serial SN-BICI-8842X) y Reserva enviada T&M (con EAN, no serial)
        Reserva.objects.create(
            id="RES-0002",
            data={
                "id": "RES-0002",
                "date": "2026-12-04",
                "shipDate": "2026-12-08",
                "name": "LUIS ROJAS",
                "idCard": "71222333",
                "phone": "3204445566",
                "sku": "ME-BICI-02",
                "amount": 2500000,
                "shipEan": "SN-BICI-8842X",
                "archived": True,
            },
        )
        Reserva.objects.create(
            id="RES-0003",
            data={
                "id": "RES-0003",
                "date": "2026-12-04",
                "shipDate": "2026-12-08",
                "name": "MARTA DIAZ",
                "idCard": "52111222",
                "phone": "3157778899",
                "sku": "TM-CABLE-01",
                "amount": 45000,
                "shipEan": "7709988776655",
                "archived": True,
            },
        )

        # Rótulo ME con serial SN-PAT-2026-001
        AppUser.objects.create(
            id="SYSTEM_METADATA",
            data={
                "rotulos": [
                    {
                        "id": "ROT-0001",
                        "date": "2026-12-05",
                        "docType": "Rotulo",
                        "labelType": "ME",
                        "name": "CARLOS PEREZ",
                        "cc": "10.102.020",
                        "phone": "3001112233",
                        "city": "Medellín - Antioquia",
                        "address": "CALLE 10 # 20-30",
                        "sku": "ME-PAT-01",
                        "prodName": "Patinete Eléctrico Pro",
                        "serial": "SN-PAT-2026-001",
                        "carrier": "Coordinadora",
                    }
                ]
            },
        )

    def test_search_by_product_name_keeps_working_across_all_document_types(self):
        res = self.admin_client.get("/api/documentos/search", {"productOrSerial": "patinete electrico"})
        self.assertEqual(res.status_code, 200)
        docs = res.json()["documents"]
        returned_keys = {(d["docType"], d["id"]) for d in docs}
        expected_keys = {
            ("Ingreso", "ING-0001"),
            ("Traslado", "TRA-0001"),
            ("Salida", self.sal1_id),
            ("Facturación", self.fac1_id),
            ("Salida", self.sal2_id),
            ("Facturación", self.fac2_id),
            ("Facturación", self.cot_id),
            ("Rótulo", "ROT-0001"),
        }
        self.assertEqual(returned_keys, expected_keys)
        self.assertEqual(len(docs), len(expected_keys))

    def test_search_by_full_and_partial_serial_returns_only_documents_with_that_serial(self):
        # 1. Búsqueda por serial completo (insensible a mayúsculas/minúsculas)
        res_full = self.admin_client.get("/api/documentos/search", {"productOrSerial": "sn-pat-2026-001"})
        self.assertEqual(res_full.status_code, 200)
        docs_full = res_full.json()["documents"]
        keys_full = {(d["docType"], d["id"]) for d in docs_full}

        # Trae únicamente los documentos donde se ingresó, trasladó, vendió, facturó y rotuló SN-PAT-2026-001
        self.assertEqual(
            keys_full,
            {
                ("Ingreso", "ING-0001"),
                ("Traslado", "TRA-0001"),
                ("Salida", self.sal1_id),
                ("Facturación", self.fac1_id),
                ("Rótulo", "ROT-0001"),
            },
        )
        # NO incluye SAL-2, FAC-2 ni COT aunque son del mismo producto Patinete Eléctrico Pro
        self.assertNotIn(("Salida", self.sal2_id), keys_full)
        self.assertNotIn(("Facturación", self.fac2_id), keys_full)
        self.assertNotIn(("Facturación", self.cot_id), keys_full)

        # 2. Búsqueda por serial parcial ("8842x") -> únicamente Ingreso ING-0001 y Reserva ME RES-0002
        res_partial = self.admin_client.get("/api/documentos/search", {"productOrSerial": "8842x"})
        self.assertEqual(res_partial.status_code, 200)
        keys_partial = {(d["docType"], d["id"]) for d in res_partial.json()["documents"]}
        self.assertEqual(keys_partial, {("Ingreso", "ING-0001"), ("Reserva", "RES-0002")})

        # 3. Un código EAN de producto T&M en Reserva (shipEan) NO se confunde con un serial ME
        res_ean = self.admin_client.get("/api/documentos/search", {"productOrSerial": "7709988776655"})
        self.assertEqual(res_ean.status_code, 200)
        self.assertEqual(res_ean.json()["documents"], [])

    def test_grouped_or_condition_preserves_and_filters_type_pve_dates_and_identity(self):
        # Serial parcial "2026-00" coincide con 001 y 002, pero combinado con Tipo=Facturación y Cliente=ANA
        # el OR agrupado (nombre OR serial) NO debe anular los filtros AND
        res = self.admin_client.get(
            "/api/documentos/search",
            {
                "productOrSerial": "2026-00",
                "docType": "Facturación",
                "q": "ANA GOMEZ",
            },
        )
        self.assertEqual(res.status_code, 200)
        docs = res.json()["documents"]
        self.assertEqual([(d["docType"], d["id"]) for d in docs], [("Facturación", self.fac2_id)])

        # Combinado con PVE="Local" -> únicamente SAL-0001
        res_pve = self.admin_client.get(
            "/api/documentos/search",
            {
                "productOrSerial": "sn-pat-2026",
                "pves": "Local",
            },
        )
        self.assertEqual(res_pve.status_code, 200)
        self.assertEqual(
            [(d["docType"], d["id"]) for d in res_pve.json()["documents"]],
            [("Salida", self.sal1_id)],
        )

    def test_multiple_matching_items_and_serials_in_same_document_never_produce_duplicates(self):
        # ING-0001 tiene 2 ítems distintos y 4 seriales que contienen "SN-PAT-2026"
        res = self.admin_client.get("/api/documentos/search", {"productOrSerial": "SN-PAT-2026"})
        self.assertEqual(res.status_code, 200)
        docs = res.json()["documents"]
        doc_keys = [(d["docType"], d["id"]) for d in docs]
        self.assertEqual(len(doc_keys), len(set(doc_keys)), "No deben generarse filas duplicadas por múltiples seriales/ítems")
        self.assertEqual(doc_keys.count(("Ingreso", "ING-0001")), 1)

    def test_admin_editing_salida_serials_syncs_linked_factura_search(self):
        # Cambiar en SAL-2 (Bodega 1, donde SN-PAT-2026-003 está disponible) el serial de 002 a 003
        sal_obj = Salida.objects.get(id=self.sal2_id)
        updated_sal = dict(sal_obj.data)
        updated_sal["items"] = [dict(updated_sal["items"][0], serials=["SN-PAT-2026-003"])]
        updated_sal["ean"] = "SN-PAT-2026-003"
        updated_sal["_isEdit"] = True

        put_res = self.admin_client.put(
            f"/api/salidas/{self.sal2_id}",
            data=json.dumps(updated_sal),
            content_type="application/json",
        )
        self.assertEqual(put_res.status_code, 200)

        # Ahora buscar 2026-003 debe traer tanto SAL-2 como FAC-2, y 2026-002 ya no debe traer FAC-2 ni SAL-2
        res_new = self.admin_client.get("/api/documentos/search", {"productOrSerial": "SN-PAT-2026-003"})
        keys_new = {(d["docType"], d["id"]) for d in res_new.json()["documents"]}
        self.assertIn(("Salida", self.sal2_id), keys_new)
        self.assertIn(("Facturación", self.fac2_id), keys_new)

        res_old = self.admin_client.get("/api/documentos/search", {"productOrSerial": "SN-PAT-2026-002"})
        keys_old = {(d["docType"], d["id"]) for d in res_old.json()["documents"]}
        self.assertNotIn(("Salida", self.sal2_id), keys_old)
        self.assertNotIn(("Facturación", self.fac2_id), keys_old)

    def test_postgresql_sql_builder_uses_distinct_exists_escaped_ilike_and_parenthesized_or(self):
        sql, params = _build_pg_documents_search_sql(
            doc_type="Facturación",
            product_or_serial_q="SN_2026%01",
            identity_q="10.102.020",
            pves=["Local"],
            date_from="2026-12-01",
            date_to="2026-12-31",
        )
        # Verificar paridad exacta de placeholders %s vs parámetros, paréntesis balanceados, DISTINCT ON y EXISTS
        self.assertEqual(sql.count("%s"), len(params))
        self.assertEqual(sql.count("("), sql.count(")"))
        self.assertIn("SELECT DISTINCT ON (doc_kind, upper(doc_id))", sql)
        self.assertIn("EXISTS (", sql)
        self.assertIn("ILIKE %s ESCAPE", sql)
        self.assertIn("AND d.doc_kind = %s", sql)
        # Verificar escape literal de comodines _ y % en el patrón ILIKE
        self.assertTrue(any(isinstance(p, str) and r"%sn\_2026\%01%" in p.lower() for p in params))


class StockModuleTotalColumnTests(TestCase):
    def setUp(self):
        cache.clear()
        self.admin_client = Client()
        AppUser.objects.create(
            id="admin@inventario.com",
            data={
                "email": "admin@inventario.com",
                "username": "ADMIN",
                "password": "StrongPassword2026!",
                "name": "Admin",
                "role": "Administrador",
                "perms": [],
            },
        )
        login_res = self.admin_client.post(
            "/api/auth/login",
            data=json.dumps({"email": "admin@inventario.com", "password": "StrongPassword2026!"}),
            content_type="application/json",
        )
        self.assertEqual(login_res.status_code, 200)

        for wh in ("Bodega 1", "Bodega 2", "Bodega 3"):
            Warehouse.objects.create(id=wh, data=wh)

        Product.objects.create(
            id="TM-001",
            data={"sku": "TM-001", "name": "Adaptador Universal", "category": "T&M", "barcode": "7701"},
        )
        Product.objects.create(
            id="ME-001",
            data={"sku": "ME-001", "name": "Scooter Urbano", "category": "ME", "barcode": ""},
        )
        Product.objects.create(
            id="ACC-001",
            data={"sku": "ACC-001", "name": "Cargador Rápido 48V", "category": "Accesorios ME", "barcode": "7702"},
        )

        # Distribución de stock:
        # TM-001 -> Bodega 1: 100, Bodega 2: 40, Bodega 3: 10 (Total global = 150)
        # ME-001 -> Bodega 1: 1 (SN-1), Bodega 2: 2 (SN-2, SN-3), Bodega 3: 0 (Total global = 3)
        # ACC-001 -> Bodega 1: 5, Bodega 2: 60, Bodega 3: 20 (Total global = 85)
        Ingreso.objects.create(
            id="ING-STK-1",
            data={
                "id": "ING-STK-1",
                "date": "2026-12-01",
                "warehouse": "Bodega 1",
                "condition": "Nuevo",
                "items": [
                    {"sku": "TM-001", "category": "T&M", "qty": 100, "serials": []},
                    {"sku": "ME-001", "category": "ME", "qty": 1, "serials": ["SN-1"]},
                    {"sku": "ACC-001", "category": "Accesorios ME", "qty": 5, "serials": []},
                ],
            },
        )
        Ingreso.objects.create(
            id="ING-STK-2",
            data={
                "id": "ING-STK-2",
                "date": "2026-12-02",
                "warehouse": "Bodega 2",
                "condition": "Nuevo",
                "items": [
                    {"sku": "TM-001", "category": "T&M", "qty": 40, "serials": []},
                    {"sku": "ME-001", "category": "ME", "qty": 2, "serials": ["SN-2", "SN-3"]},
                    {"sku": "ACC-001", "category": "Accesorios ME", "qty": 60, "serials": []},
                ],
            },
        )
        Ingreso.objects.create(
            id="ING-STK-3",
            data={
                "id": "ING-STK-3",
                "date": "2026-12-03",
                "warehouse": "Bodega 3",
                "condition": "Nuevo",
                "items": [
                    {"sku": "TM-001", "category": "T&M", "qty": 10, "serials": []},
                    {"sku": "ACC-001", "category": "Accesorios ME", "qty": 20, "serials": []},
                ],
            },
        )

    def test_stock_total_without_warehouse_filter_sums_all_warehouses_and_keeps_breakdown(self):
        res = self.admin_client.get("/api/stock/summary")
        self.assertEqual(res.status_code, 200)
        body = res.json()
        self.assertTrue(body["isConsolidated"])
        self.assertEqual(body["totalCount"], 3)
        self.assertEqual(body["grandTotalUnits"], 150 + 3 + 85)

        by_sku = {r["sku"]: r for r in body["results"]}
        self.assertEqual(by_sku["TM-001"]["bodega"], "GLOBAL")
        self.assertEqual(by_sku["TM-001"]["total"], 150)
        self.assertEqual(
            by_sku["TM-001"]["stock_fisico"],
            [
                {"warehouse": "Bodega 1", "qty": 100},
                {"warehouse": "Bodega 2", "qty": 40},
                {"warehouse": "Bodega 3", "qty": 10},
            ],
        )

        self.assertEqual(by_sku["ME-001"]["total"], 3)
        self.assertEqual(
            by_sku["ME-001"]["stock_fisico"],
            [
                {"warehouse": "Bodega 1", "qty": 1, "serials": ["SN-1"]},
                {"warehouse": "Bodega 2", "qty": 2, "serials": ["SN-2", "SN-3"]},
                {"warehouse": "Bodega 3", "qty": 0, "serials": []},
            ],
        )

    def test_stock_total_with_multiple_and_single_warehouse_filters(self):
        # 1. Varias bodegas seleccionadas (Bodega 1 y Bodega 3) -> excluye Bodega 2
        res_multi = self.admin_client.get("/api/stock/summary", {"warehouses": "Bodega 1,Bodega 3"})
        self.assertEqual(res_multi.status_code, 200)
        by_sku_multi = {r["sku"]: r for r in res_multi.json()["results"]}

        self.assertEqual(by_sku_multi["TM-001"]["bodega"], "Bodega 1, Bodega 3")
        self.assertEqual(by_sku_multi["TM-001"]["total"], 110)  # 100 + 10
        self.assertEqual(
            by_sku_multi["TM-001"]["stock_fisico"],
            [{"warehouse": "Bodega 1", "qty": 100}, {"warehouse": "Bodega 3", "qty": 10}],
        )
        self.assertEqual(by_sku_multi["ACC-001"]["total"], 25)  # 5 + 20

        # 2. Una única bodega seleccionada (Bodega 2) -> muestra únicamente el total de Bodega 2
        res_single = self.admin_client.get("/api/stock/summary", {"warehouses": "Bodega 2"})
        self.assertEqual(res_single.status_code, 200)
        by_sku_single = {r["sku"]: r for r in res_single.json()["results"]}

        self.assertEqual(by_sku_single["TM-001"]["bodega"], "Bodega 2")
        self.assertEqual(by_sku_single["TM-001"]["total"], 40)
        self.assertEqual(by_sku_single["TM-001"]["stock_fisico"], [{"warehouse": "Bodega 2", "qty": 40}])
        self.assertEqual(by_sku_single["ACC-001"]["total"], 60)

    def test_stock_sorting_by_filtered_total_and_pagination_consistency(self):
        # En Bodega 2: ACC-001 tiene 60, TM-001 tiene 40, ME-001 tiene 2
        # (distinto al orden global donde TM-001=150 > ACC-001=85 > ME-001=3).
        # Ordenar por total DESC con filtro Bodega 2 debe respetar el Total filtrado y paginar sin inconsistencias.
        p1 = self.admin_client.get(
            "/api/stock/summary",
            {"warehouses": "Bodega 2", "sortBy": "total", "sortOrder": "desc", "page": 1, "pageSize": 2},
        )
        self.assertEqual(p1.status_code, 200)
        d1 = p1.json()
        self.assertEqual(d1["totalCount"], 3)
        self.assertEqual(d1["totalPages"], 2)
        self.assertEqual(d1["grandTotalUnits"], 60 + 40 + 2)
        self.assertEqual([(r["sku"], r["total"]) for r in d1["results"]], [("ACC-001", 60), ("TM-001", 40)])

        p2 = self.admin_client.get(
            "/api/stock/summary",
            {"warehouses": "Bodega 2", "sortBy": "total", "sortOrder": "desc", "page": 2, "pageSize": 2},
        )
        self.assertEqual(p2.status_code, 200)
        d2 = p2.json()
        self.assertEqual([(r["sku"], r["total"]) for r in d2["results"]], [("ME-001", 2)])


class VentasYTrasladoSerialDeductionRegressionTests(TestCase):
    def setUp(self):
        cache.clear()
        self.admin_client = Client()
        AppUser.objects.create(
            id="admin@inventario.com",
            data={
                "email": "admin@inventario.com",
                "username": "ADMIN",
                "password": "StrongPassword2026!",
                "name": "Admin",
                "role": "Administrador",
                "perms": [],
            },
        )
        login_res = self.admin_client.post(
            "/api/auth/login",
            data=json.dumps({"email": "admin@inventario.com", "password": "StrongPassword2026!"}),
            content_type="application/json",
        )
        self.assertEqual(login_res.status_code, 200)

        for wh in ("Bodega Principal", "Bodega Norte"):
            Warehouse.objects.create(id=wh, data=wh)

        Product.objects.create(
            id="ME-CAM-01",
            data={
                "sku": "ME-CAM-01",
                "name": "Caminador Eléctrico Pro",
                "category": "ME",
                "barcode": "",
            },
        )

    def _factura_payload(self, date_str="2026-04-17", serial="CAM-SER-001", qty=1):
        return {
            "date": date_str,
            "docType": "Factura De Venta",
            "client": "CLIENTE CAMINADOR",
            "nit": "900555111",
            "direccion": "CRA 45 # 10-20",
            "telefono": "3005551122",
            "departamento": "Antioquia",
            "ciudad": "Medellín",
            "correo": "CLIENTE@TEST.COM",
            "observaciones": f"SERIALES / EAN: {serial}",
            "items": [
                {
                    "rowType": "catalog",
                    "sku": "ME-CAM-01",
                    "qty": qty,
                    "desc": "CAMINADOR ELÉCTRICO PRO",
                    "unitPrice": 2400000,
                    "discount": 0,
                    "serials": [serial],
                }
            ],
        }

    def test_venta_caminador_deducts_serial_and_stock_even_with_client_server_clock_skew_or_non_iso_dates(self):
        # Simular ingreso previo guardado con reloj de navegador adelantado (2026-12-17) y fecha formato DD/MM/YYYY
        Ingreso.objects.create(
            id="ING-CAM-01",
            data={
                "id": "ING-CAM-01",
                "date": "17/12/2026",
                "createdAt": "2026-12-17T19:00:00.000Z",
                "warehouse": "Bodega Principal",
                "condition": "Nuevo",
                "items": [
                    {
                        "sku": "ME-CAM-01",
                        "name": "Caminador Eléctrico Pro",
                        "category": "ME",
                        "qty": 2,
                        "serials": ["CAM-SER-001", "CAM-SER-002"],
                    }
                ],
            },
        )

        # Procesar venta del caminador con fecha real anterior (2026-04-17) o timestamp del servidor menor
        sale_res = self.admin_client.post(
            "/api/salidas/create-atomic",
            data=json.dumps({
                "idempotency_key": str(uuid.uuid4()),
                "salida": {
                    "date": "2026-04-17",
                    "warehouse": "Bodega Principal",
                    "pve": "Local",
                    "client": "Nombre: CLIENTE CAMINADOR | Cédula: 900555111 | Contacto: 3005551122",
                    "ean": "CAM-SER-001",
                    "items": [
                        {
                            "sku": "ME-CAM-01",
                            "name": "Caminador Eléctrico Pro",
                            "category": "ME",
                            "qty": 1,
                            "price": 2400000,
                            "warehouse": "Bodega Principal",
                            "serials": ["cam-ser-001"],  # Incluso con variación de mayúsculas/minúsculas
                        }
                    ],
                },
                "factura": self._factura_payload("2026-04-17", "CAM-SER-001", 1),
            }),
            content_type="application/json",
        )
        self.assertEqual(sale_res.status_code, 201, sale_res.content)

        # Verificar que CAM-SER-001 fue descontado y solo queda CAM-SER-002 (1 unidad)
        stock, serials = _compute_live_stock_and_serials({"ME-CAM-01"})
        self.assertEqual(stock["ME-CAM-01"]["Bodega Principal"], 1)
        self.assertEqual(serials["ME-CAM-01"]["Bodega Principal"], {"CAM-SER-002"})

        summary_res = self.admin_client.get("/api/stock/summary", {"products": "ME-CAM-01"})
        self.assertEqual(summary_res.status_code, 200)
        row = summary_res.json()["results"][0]
        self.assertEqual(row["total"], 1)
        by_wh = {b["warehouse"]: b for b in row["stock_fisico"]}
        self.assertEqual(by_wh["Bodega Principal"]["qty"], 1)
        self.assertEqual(by_wh["Bodega Principal"]["serials"], ["CAM-SER-002"])

        # Intentar volver a vender CAM-SER-001 debe ser rechazado con 409
        dup_sale = self.admin_client.post(
            "/api/salidas/create-atomic",
            data=json.dumps({
                "idempotency_key": str(uuid.uuid4()),
                "salida": {
                    "date": "2026-04-17",
                    "warehouse": "Bodega Principal",
                    "pve": "Local",
                    "items": [
                        {
                            "sku": "ME-CAM-01",
                            "category": "ME",
                            "qty": 1,
                            "price": 2400000,
                            "serials": ["CAM-SER-001"],
                        }
                    ],
                },
                "factura": self._factura_payload("2026-04-17", "CAM-SER-001", 1),
            }),
            content_type="application/json",
        )
        self.assertEqual(dup_sale.status_code, 409)

    def test_traslado_caminador_deducts_origin_and_places_in_destination_without_duplicating_serial(self):
        # Ingreso con fecha/reloj adelantado respecto al traslado
        Ingreso.objects.create(
            id="ING-CAM-02",
            data={
                "id": "ING-CAM-02",
                "date": "2026-12-18",
                "createdAt": "2026-12-18T01:30:00.000Z",
                "warehouse": "Bodega Principal",
                "condition": "Nuevo",
                "items": [
                    {
                        "sku": "ME-CAM-01",
                        "name": "Caminador Eléctrico Pro",
                        "category": "ME",
                        "qty": 2,
                        "serials": ["CAM-TR-101", "CAM-TR-102"],
                    }
                ],
            },
        )

        # Traslado de 1 caminador (CAM-TR-101) de Bodega Principal -> Bodega Norte con fecha 2026-12-17
        tra_res = self.admin_client.put(
            "/api/traslados/TRA-0001",
            data=json.dumps({
                "id": "TRA-0001",
                "date": "2026-12-17",
                "originWarehouse": "Bodega Principal",
                "destWarehouse": "Bodega Norte",
                "createdAt": "2026-12-17T14:00:00.000Z",
                "items": [
                    {
                        "sku": "ME-CAM-01",
                        "name": "Caminador Eléctrico Pro",
                        "qty": 1,
                        "serials": ["CAM-TR-101"],
                    }
                ],
            }),
            content_type="application/json",
        )
        self.assertEqual(tra_res.status_code, 200, tra_res.content)

        # Bodega que sale (Bodega Principal) DEBE descontar serial y artículo (queda 1: CAM-TR-102)
        # Bodega que recibe (Bodega Norte) DEBE recibir serial y artículo (queda 1: CAM-TR-101)
        # Total global DEBE mantenerse en 2 (nunca inflarse a 3)
        stock, serials = _compute_live_stock_and_serials({"ME-CAM-01"})
        self.assertEqual(stock["ME-CAM-01"]["Bodega Principal"], 1)
        self.assertEqual(serials["ME-CAM-01"]["Bodega Principal"], {"CAM-TR-102"})
        self.assertEqual(stock["ME-CAM-01"]["Bodega Norte"], 1)
        self.assertEqual(serials["ME-CAM-01"]["Bodega Norte"], {"CAM-TR-101"})

        summary_res = self.admin_client.get("/api/stock/summary", {"products": "ME-CAM-01"})
        row = summary_res.json()["results"][0]
        self.assertEqual(row["total"], 2)
        by_wh = {b["warehouse"]: b for b in row["stock_fisico"]}
        self.assertEqual(by_wh["Bodega Principal"], {"warehouse": "Bodega Principal", "qty": 1, "serials": ["CAM-TR-102"]})
        self.assertEqual(by_wh["Bodega Norte"], {"warehouse": "Bodega Norte", "qty": 1, "serials": ["CAM-TR-101"]})

        # Ahora vender CAM-TR-101 desde Bodega Norte debe dejar Bodega Norte en 0
        sale_dest_res = self.admin_client.post(
            "/api/salidas/create-atomic",
            data=json.dumps({
                "idempotency_key": str(uuid.uuid4()),
                "salida": {
                    "date": "2026-12-17",
                    "warehouse": "Bodega Norte",
                    "pve": "Local",
                    "items": [
                        {
                            "sku": "ME-CAM-01",
                            "category": "ME",
                            "qty": 1,
                            "price": 2400000,
                            "warehouse": "Bodega Norte",
                            "serials": ["CAM-TR-101"],
                        }
                    ],
                },
                "factura": self._factura_payload("2026-12-17", "CAM-TR-101", 1),
            }),
            content_type="application/json",
        )
        self.assertEqual(sale_dest_res.status_code, 201, sale_dest_res.content)

        stock_after, serials_after = _compute_live_stock_and_serials({"ME-CAM-01"})
        self.assertEqual(stock_after["ME-CAM-01"]["Bodega Principal"], 1)
        self.assertEqual(serials_after["ME-CAM-01"]["Bodega Principal"], {"CAM-TR-102"})
        self.assertEqual(stock_after["ME-CAM-01"]["Bodega Norte"], 0)
        self.assertEqual(serials_after["ME-CAM-01"]["Bodega Norte"], set())

    def test_api_ingreso_overrides_future_browser_clock_created_at_and_multi_warehouse_salida_deducts_per_item(self):
        # 1. El navegador envía un createdAt futuro (reloj de PC desconfigurado en año 2099);
        #    el servidor debe estampar su propio timezone.now() autoritativo.
        ing1 = self.admin_client.put(
            "/api/ingresos/ING-CLK-1",
            data=json.dumps({
                "id": "ING-CLK-1",
                "date": "2026/06/15",
                "createdAt": "2099-12-31T23:59:59.000Z",
                "warehouse": "Bodega Principal",
                "condition": "Nuevo",
                "items": [{"sku": "ME-CAM-01", "category": "ME", "qty": 1, "serials": ["CAM-W1-01"]}],
            }),
            content_type="application/json",
        )
        self.assertEqual(ing1.status_code, 200)
        saved_doc1 = ing1.json()["document"]
        self.assertEqual(saved_doc1["date"], "2026-06-15")
        self.assertNotIn("2099-", saved_doc1["createdAt"])

        ing2 = self.admin_client.put(
            "/api/ingresos/ING-CLK-2",
            data=json.dumps({
                "id": "ING-CLK-2",
                "date": "2026-06-15",
                "warehouse": "Bodega Norte",
                "condition": "Nuevo",
                "items": [{"sku": "ME-CAM-01", "category": "ME", "qty": 1, "serials": ["CAM-W2-01"]}],
            }),
            content_type="application/json",
        )
        self.assertEqual(ing2.status_code, 200)

        # 2. Venta con 2 ítems añadidos desde bodegas distintas en la misma salida
        multi_sale = self.admin_client.post(
            "/api/salidas/create-atomic",
            data=json.dumps({
                "idempotency_key": str(uuid.uuid4()),
                "salida": {
                    "date": "2026-06-16",
                    "warehouse": "Bodega Norte",  # Última bodega seleccionada en el combo global
                    "pve": "Local",
                    "items": [
                        {
                            "sku": "ME-CAM-01",
                            "category": "ME",
                            "qty": 1,
                            "price": 2400000,
                            "warehouse": "Bodega Principal",
                            "serials": ["CAM-W1-01"],
                        },
                        {
                            "sku": "ME-CAM-01",
                            "category": "ME",
                            "qty": 1,
                            "price": 2400000,
                            "warehouse": "Bodega Norte",
                            "serials": ["CAM-W2-01"],
                        },
                    ],
                },
                "factura": self._factura_payload("2026-06-16", "CAM-W1-01, CAM-W2-01", 2),
            }),
            content_type="application/json",
        )
        self.assertEqual(multi_sale.status_code, 201, multi_sale.content)

        stock, serials = _compute_live_stock_and_serials({"ME-CAM-01"})
        self.assertEqual(stock["ME-CAM-01"]["Bodega Principal"], 0)
        self.assertEqual(stock["ME-CAM-01"]["Bodega Norte"], 0)
        self.assertEqual(serials["ME-CAM-01"]["Bodega Principal"], set())
        self.assertEqual(serials["ME-CAM-01"]["Bodega Norte"], set())





