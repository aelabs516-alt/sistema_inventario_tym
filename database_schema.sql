-- Script de Inicialización de Base de Datos para PostgreSQL (PgAdmin)
-- Este script crea exactamente las 12 tablas con la estructura de Llave Primaria en Texto y bloque JSON.

-- Tabla: User
CREATE TABLE IF NOT EXISTS "User" (
    "id" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    CONSTRAINT "User_pkey" PRIMARY KEY ("id")
);

-- Tabla: Product
CREATE TABLE IF NOT EXISTS "Product" (
    "id" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    CONSTRAINT "Product_pkey" PRIMARY KEY ("id")
);

-- Tabla: Warehouse
CREATE TABLE IF NOT EXISTS "Warehouse" (
    "id" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    CONSTRAINT "Warehouse_pkey" PRIMARY KEY ("id")
);

-- Tabla: Pve
CREATE TABLE IF NOT EXISTS "Pve" (
    "id" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    CONSTRAINT "Pve_pkey" PRIMARY KEY ("id")
);

-- Tabla: Carrier
CREATE TABLE IF NOT EXISTS "Carrier" (
    "id" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    CONSTRAINT "Carrier_pkey" PRIMARY KEY ("id")
);

-- Tabla: Seller
CREATE TABLE IF NOT EXISTS "Seller" (
    "id" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    CONSTRAINT "Seller_pkey" PRIMARY KEY ("id")
);

-- Tabla: Ingreso
CREATE TABLE IF NOT EXISTS "Ingreso" (
    "id" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    CONSTRAINT "Ingreso_pkey" PRIMARY KEY ("id")
);

-- Tabla: Salida
CREATE TABLE IF NOT EXISTS "Salida" (
    "id" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    CONSTRAINT "Salida_pkey" PRIMARY KEY ("id")
);

-- Tabla: Traslado
CREATE TABLE IF NOT EXISTS "Traslado" (
    "id" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    CONSTRAINT "Traslado_pkey" PRIMARY KEY ("id")
);

-- Tabla: Reserva
CREATE TABLE IF NOT EXISTS "Reserva" (
    "id" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    CONSTRAINT "Reserva_pkey" PRIMARY KEY ("id")
);

-- Tabla: Salida
CREATE TABLE IF NOT EXISTS "salidas" (
    "id" VARCHAR(255) NOT NULL,
    "data" JSONB NOT NULL,
    "series" VARCHAR(32) NULL,
    "consecutive_number" BIGINT NULL,
    "idempotency_key" VARCHAR(128) NULL,
    "venta_num" VARCHAR(128) NULL,
    CONSTRAINT "salidas_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "uniq_salida_series_consec" UNIQUE ("series", "consecutive_number"),
    CONSTRAINT "uniq_salida_idempotency_key" UNIQUE ("idempotency_key")
);

-- Tabla: Factura (Cotización, Pre-Factura y Factura De Venta)
CREATE TABLE IF NOT EXISTS "facturas" (
    "id" VARCHAR(255) NOT NULL,
    "data" JSONB NOT NULL,
    "doc_type" VARCHAR(64) NULL,
    "consecutive_number" BIGINT NULL,
    "idempotency_key" VARCHAR(128) NULL,
    "salida_ref_id" VARCHAR(255) NULL,
    CONSTRAINT "facturas_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "uniq_factura_doctype_consec" UNIQUE ("doc_type", "consecutive_number"),
    CONSTRAINT "uniq_factura_idempotency_key" UNIQUE ("idempotency_key"),
    CONSTRAINT "uniq_factura_salida_ref" UNIQUE ("salida_ref_id")
);

-- Tabla de Control Atómico de Consecutivos (SELECT ... FOR UPDATE)
CREATE TABLE IF NOT EXISTS "document_sequences" (
    "doc_type" VARCHAR(64) NOT NULL,
    "prefix" VARCHAR(16) NOT NULL,
    "last_number" BIGINT NOT NULL DEFAULT 0,
    "padding" SMALLINT NOT NULL DEFAULT 4,
    "updated_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT "document_sequences_pkey" PRIMARY KEY ("doc_type"),
    CONSTRAINT "document_sequences_prefix_key" UNIQUE ("prefix")
);

-- Tabla de Idempotencia Transaccional por Intento de Creación
CREATE TABLE IF NOT EXISTS "idempotency_records" (
    "idempotency_key" VARCHAR(128) NOT NULL,
    "scope" VARCHAR(64) NOT NULL,
    "user_id" VARCHAR(255) NOT NULL,
    "request_hash" VARCHAR(64) NOT NULL,
    "resource_id" VARCHAR(255) NOT NULL,
    "secondary_resource_id" VARCHAR(255) NULL,
    "response_payload" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("idempotency_key")
);

-- Tabla: Garantia
CREATE TABLE IF NOT EXISTS "Garantia" (
    "id" TEXT NOT NULL,
    "data" JSONB NOT NULL,
    CONSTRAINT "Garantia_pkey" PRIMARY KEY ("id")
);

-- Nota: Si requieres borrar todas las tablas y empezar de cero en PgAdmin,
-- puedes descomentar las siguientes líneas y ejecutarlas antes de crear las tablas:
/*
DROP TABLE IF EXISTS "User";
DROP TABLE IF EXISTS "Product";
DROP TABLE IF EXISTS "Warehouse";
DROP TABLE IF EXISTS "Pve";
DROP TABLE IF EXISTS "Carrier";
DROP TABLE IF EXISTS "Seller";
DROP TABLE IF EXISTS "Ingreso";
DROP TABLE IF EXISTS "Salida";
DROP TABLE IF EXISTS "Traslado";
DROP TABLE IF EXISTS "Reserva";
DROP TABLE IF EXISTS "Factura";
DROP TABLE IF EXISTS "Garantia";
*/
