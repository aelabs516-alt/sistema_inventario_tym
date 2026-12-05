import base64
import json
from django.test import TestCase, Client
from core.security import register_authenticated_session
from .models import AppUser, Salida


class SalidaCarrierGuidePdfTests(TestCase):
    def setUp(self):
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
