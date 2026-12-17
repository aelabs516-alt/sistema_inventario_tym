/* ==========================================================================
   LÓGICA PRINCIPAL DEL SISTEMA - INVENTARIO 360°
   ========================================================================== */
// --- DATOS DE SEMILLA E INICIALIZACIÓN ---
const DEFAULT_USER = {
  email: "admin@inventario.com",
  username: "ADMIN",
  password: "123456",
  name: "Administrador",
  role: "Administrador",
  perms: []
};

// Se reestablecen todas las listas a vacío para iniciar desde cero a ingresar información
const DEFAULT_WAREHOUSES = [];
const DEFAULT_CARRIERS = [];
const DEFAULT_PRODUCTS = [];
const DEFAULT_SELLERS = [];
const DEFAULT_INGRESOS = [];
const DEFAULT_SALIDAS = [];
const DEFAULT_TRASLADOS = [];

const DEFAULT_PVE = [
  "Descuento Nómina",
  "Local",
  "MasterShop",
  "Mercado Libre Despacho",
  "Mercado Libre Flex",
  "Mercado Libre Full",
  "Bogotá Eladio",
  "Bogotá Mediortopedicos",
  "Falabella",
  "Los Pinos"
];

// Rutina de Limpieza para forzar inicio limpio conservando credenciales
(function() {
  if (localStorage.getItem("inv360_reset_v8") !== "true") {
    // Eliminar datos antiguos de localStorage
    localStorage.removeItem("inv360_users");
    localStorage.removeItem("inv360_active_user");
    localStorage.removeItem("inv360_products");
    localStorage.removeItem("inv360_warehouses");
    localStorage.removeItem("inv360_carriers");
    localStorage.removeItem("inv360_sellers");
    localStorage.removeItem("inv360_ingresos");
    localStorage.removeItem("inv360_salidas");
    localStorage.removeItem("inv360_traslados");
    localStorage.removeItem("inv360_simulations");
    localStorage.removeItem("inv360_pve");

    // Reestablecer usuario administrador base
    const adminUser = { ...DEFAULT_USER };
    
    // Marcar como ya configurada para evitar la alerta de primer inicio
    localStorage.setItem("inv360_admin_password_set", "true");
    
    localStorage.setItem("inv360_users", JSON.stringify([adminUser]));
    localStorage.setItem("inv360_reset_v8", "true");
  }
})();

// --- GESTIÓN DE STATE EN LOCALSTORAGE Y BACKEND ---
// Variables globales para fotos y rastreo de edición
let productPhotoBase64 = "";
let userPhotoBase64 = "";
let editingProductSku = null;
let editingUserEmail = null;
let editingSellerName = null;
let isSubmittingProduct = false;

window.getNextFolio = function(docsArray) {
  let maxFolio = 0;
  for (const doc of docsArray) {
    if (doc.id) {
      const match = doc.id.match(/\d+$/);
      if (match) {
        const num = parseInt(match[0], 10);
        if (num > maxFolio) {
          maxFolio = num;
        }
      }
    }
  }
  return String(maxFolio + 1).padStart(4, "0");
};

const State = {
  users: [DEFAULT_USER],
  activeUser: JSON.parse(localStorage.getItem("inv360_active_user")) || null,
  products: DEFAULT_PRODUCTS,
  warehouses: DEFAULT_WAREHOUSES,
  carriers: DEFAULT_CARRIERS,
  sellers: DEFAULT_SELLERS,
  pve: DEFAULT_PVE,
  backup: { frequency: "Mensual", time: "02:00", emails: "operaciones@tecnologiaymovilidad.com" },
  ingresos: DEFAULT_INGRESOS,
  salidas: DEFAULT_SALIDAS,
  traslados: DEFAULT_TRASLADOS,
  simulations: [],
  reservas: [],
  backupsLog: [],
  garantias: [],
  pedidosAccesorios: [],
  rotulos: [],
  facturacion: [],
  bajaRotacionDias: 30,
  
  save(onlyKeys = null) {
    invalidateInventoryCache();
    const metadataKeys = ['backup', 'backupsLog', 'pedidosAccesorios', 'rotulos', 'simulations', 'bajaRotacionDias'];
    const shouldSyncMetadata = !Array.isArray(onlyKeys) || onlyKeys.some(k => metadataKeys.includes(k));

    if (shouldSyncMetadata) {
      const metadataState = {
        backup: this.backup,
        backupsLog: this.backupsLog,
        pedidosAccesorios: this.pedidosAccesorios,
        rotulos: this.rotulos,
        simulations: this.simulations,
        bajaRotacionDias: this.bajaRotacionDias || 30
      };
      const sendMetadataSync = () => fetch('/api/sync-metadata', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify(metadataState)
      });

      sendMetadataSync().then(async res => {
        if (res.status === 401) {
          try {
            const meCheck = await fetch('/api/auth/me', { credentials: 'same-origin' });
            if (meCheck.ok) {
              await sendMetadataSync();
              return;
            }
          } catch (e) {
            return;
          }
          State.activeUser = null;
          if (typeof showCustomAlert === 'function') {
            showCustomAlert("⚠️ Tu sesión expiró por inactividad. Por favor inicia sesión nuevamente.", "warning");
          }
          if (typeof showLogin === 'function') showLogin();
        }
      }).catch(e => console.error("Error al sincronizar metadata:", e));
    }

    if (typeof previousStateSnapshot === 'undefined' || !previousStateSnapshot) return;

    const models = [
      { key: 'users', idField: 'email' },
      { key: 'products', idField: 'sku' },
      { key: 'warehouses', idField: null },
      { key: 'pve', idField: null },
      { key: 'carriers', idField: null },
      { key: 'sellers', idField: 'name' },
      { key: 'ingresos', idField: 'id' },
      { key: 'salidas', idField: 'id' },
      { key: 'traslados', idField: 'id' },
      { key: 'reservas', idField: 'id' },
      { key: 'facturacion', idField: 'id' },
      { key: 'garantias', idField: 'id' }
    ];

    const targetModels = Array.isArray(onlyKeys)
      ? models.filter(m => onlyKeys.includes(m.key))
      : models;

    targetModels.forEach(model => {
      const currentList = this[model.key] || [];
      const previousList = previousStateSnapshot[model.key] || [];
      
      if (model.idField === null) {
        const currentSet = new Set(currentList);
        const previousSet = new Set(previousList);
        currentList.forEach(item => {
           if (!previousSet.has(item)) {
              fetch(`/api/${model.key}/${encodeURIComponent(item)}`, {
                method: 'PUT',
                credentials: 'same-origin',
                headers: {'Content-Type':'application/json'},
                body: JSON.stringify(item)
              });
           }
        });
        previousList.forEach(item => {
           if (!currentSet.has(item)) {
              fetch(`/api/${model.key}/${encodeURIComponent(item)}`, {
                method: 'DELETE',
                credentials: 'same-origin'
              });
           }
        });
        previousStateSnapshot[model.key] = [...currentList];
        return;
      }

      const currentMap = new Map();
      currentList.forEach(item => {
        if (item && item[model.idField]) currentMap.set(item[model.idField], item);
      });
      
      const previousMap = new Map();
      previousList.forEach(item => {
        if (item && item[model.idField]) previousMap.set(item[model.idField], item);
      });

      const nextSnapshotList = [];
      currentMap.forEach((item, id) => {
        const prevItem = previousMap.get(id);
        if (!prevItem || JSON.stringify(item) !== JSON.stringify(prevItem)) {
          fetch(`/api/${model.key}/${encodeURIComponent(id)}`, {
            method: 'PUT',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(item)
          });
          nextSnapshotList.push(JSON.parse(JSON.stringify(item)));
        } else {
          nextSnapshotList.push(prevItem);
        }
      });

      previousMap.forEach((item, id) => {
        if (!currentMap.has(id)) {
          fetch(`/api/${model.key}/${encodeURIComponent(id)}`, {
            method: 'DELETE',
            credentials: 'same-origin'
          });
        }
      });

      previousStateSnapshot[model.key] = nextSnapshotList;
    });
  }
};

let previousStateSnapshot = null;
let _photosHydrationInFlight = false;
let _photosHydrationTimer = null;
let _localMutationEpoch = 0;
let _activeTransactionalWrites = 0;

function generateIdempotencyKey() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }
  return `idem-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}-${Math.random().toString(36).slice(2, 10)}`;
}

function deduplicateCollectionById(list, idField = "id") {
  if (!Array.isArray(list)) return [];
  const seen = new Map();
  list.forEach(item => {
    if (item && typeof item === "object" && item[idField]) {
      seen.set(item[idField], item);
    }
  });
  return Array.from(seen.values());
}

function upsertStateRecord(collectionKey, record, idField = "id", snapshotRecord = null) {
  if (!record || !record[idField]) return;
  _localMutationEpoch++;
  const recId = record[idField];
  const clonedLive = cloneStateCollection(record);
  const clonedSnap = cloneStateCollection(snapshotRecord || record);

  if (!Array.isArray(State[collectionKey])) {
    State[collectionKey] = [];
  }
  const existingIdx = State[collectionKey].findIndex(x => x && x[idField] === recId);
  if (existingIdx !== -1) {
    State[collectionKey][existingIdx] = clonedLive;
  } else {
    State[collectionKey].push(clonedLive);
  }

  if (previousStateSnapshot) {
    if (!Array.isArray(previousStateSnapshot[collectionKey])) {
      previousStateSnapshot[collectionKey] = [];
    }
    const snapIdx = previousStateSnapshot[collectionKey].findIndex(x => x && x[idField] === recId);
    if (snapIdx !== -1) {
      previousStateSnapshot[collectionKey][snapIdx] = clonedSnap;
    } else {
      previousStateSnapshot[collectionKey].push(clonedSnap);
    }
  }
  invalidateInventoryCache();
}

function removeStateRecord(collectionKey, recordId, idField = "id") {
  if (!recordId) return;
  _localMutationEpoch++;
  if (Array.isArray(State[collectionKey])) {
    State[collectionKey] = State[collectionKey].filter(x => !x || x[idField] !== recordId);
  }
  if (previousStateSnapshot && Array.isArray(previousStateSnapshot[collectionKey])) {
    previousStateSnapshot[collectionKey] = previousStateSnapshot[collectionKey].filter(x => !x || x[idField] !== recordId);
  }
  invalidateInventoryCache();
}

function hasRenderablePhoto(val) {
  return Boolean(val && typeof val === "string" && val !== "__LAZY_IMAGE__");
}

function cloneStateCollection(val) {
  const safeVal = val || [];
  if (typeof structuredClone === "function") {
    try {
      return structuredClone(safeVal);
    } catch (e) {}
  }
  return JSON.parse(JSON.stringify(safeVal));
}

async function hydrateLazyPhotosInBackground() {
  if (_photosHydrationInFlight || !State.activeUser) return;
  const needsProductPhotos = Array.isArray(State.products) && State.products.some(p => p && p.photo === "__LAZY_IMAGE__");
  const needsUserPhotos = (Array.isArray(State.users) && State.users.some(u => u && u.photo === "__LAZY_IMAGE__")) ||
    (State.activeUser && State.activeUser.photo === "__LAZY_IMAGE__");
  if (!needsProductPhotos && !needsUserPhotos) return;

  _photosHydrationInFlight = true;
  try {
    const res = await fetch('/api/photos-map');
    if (!res.ok) return;
    const mapData = await res.json();
    const prodPhotos = (mapData && mapData.products) || {};
    const userPhotos = (mapData && mapData.users) || {};

    const prodPhotosLower = Object.create(null);
    Object.keys(prodPhotos).forEach(k => {
      prodPhotosLower[String(k).toLowerCase()] = prodPhotos[k];
    });

    const userPhotosLower = Object.create(null);
    Object.keys(userPhotos).forEach(k => {
      userPhotosLower[String(k).toLowerCase()] = userPhotos[k];
    });

    let updatedProducts = false;
    (State.products || []).forEach(p => {
      if (!p || !p.sku) return;
      const fullPhoto = prodPhotos[p.sku] || prodPhotosLower[String(p.sku).toLowerCase()];
      if (fullPhoto && p.photo === "__LAZY_IMAGE__") {
        p.photo = fullPhoto;
        updatedProducts = true;
      }
    });

    if (updatedProducts && previousStateSnapshot && Array.isArray(previousStateSnapshot.products)) {
      previousStateSnapshot.products.forEach(sp => {
        if (!sp || !sp.sku) return;
        const fullPhoto = prodPhotos[sp.sku] || prodPhotosLower[String(sp.sku).toLowerCase()];
        if (fullPhoto && sp.photo === "__LAZY_IMAGE__") {
          sp.photo = fullPhoto;
        }
      });
    }

    let updatedUsers = false;
    (State.users || []).forEach(u => {
      if (!u || !u.email) return;
      const fullPhoto = userPhotos[u.email] || userPhotosLower[String(u.email).toLowerCase()];
      if (fullPhoto && u.photo === "__LAZY_IMAGE__") {
        u.photo = fullPhoto;
        updatedUsers = true;
      }
    });

    if (updatedUsers && previousStateSnapshot && Array.isArray(previousStateSnapshot.users)) {
      previousStateSnapshot.users.forEach(su => {
        if (!su || !su.email) return;
        const fullPhoto = userPhotos[su.email] || userPhotosLower[String(su.email).toLowerCase()];
        if (fullPhoto && su.photo === "__LAZY_IMAGE__") {
          su.photo = fullPhoto;
        }
      });
    }

    if (State.activeUser && State.activeUser.email) {
      const activePhoto = userPhotos[State.activeUser.email] || userPhotosLower[String(State.activeUser.email).toLowerCase()];
      if (activePhoto && State.activeUser.photo === "__LAZY_IMAGE__") {
        State.activeUser.photo = activePhoto;
        const avatarEl = document.getElementById("user-avatar");
        if (avatarEl) avatarEl.src = activePhoto;
      }
    }

    // Refrescar únicamente si el usuario tiene abierta en pantalla una tabla con miniaturas
    if (updatedProducts) {
      const creacionMod = document.getElementById("module-creacion");
      const tabProd = document.getElementById("tab-productos");
      if (creacionMod && !creacionMod.classList.contains("hidden") && tabProd && tabProd.classList.contains("active")) {
        renderProductsList(document.getElementById("search-products-list")?.value.trim() || "");
      }
      const stockMod = document.getElementById("module-stock");
      if (stockMod && !stockMod.classList.contains("hidden")) {
        renderStockProjectionsTable();
      }
      const stockBasicMod = document.getElementById("module-stock-basic");
      if (stockBasicMod && !stockBasicMod.classList.contains("hidden")) {
        renderStockBasicTable();
      }
      const brMod = document.getElementById("module-baja-rotacion");
      if (brMod && !brMod.classList.contains("hidden")) {
        renderBajaRotacionTable();
      }
    }

    if (updatedUsers) {
      const creacionMod = document.getElementById("module-creacion");
      const tabUsers = document.getElementById("tab-usuarios");
      if (creacionMod && !creacionMod.classList.contains("hidden") && tabUsers && tabUsers.classList.contains("active")) {
        renderUsersList();
      }
    }
  } catch (err) {
    console.warn("Hidratación diferida de fotos omitida:", err);
  } finally {
    _photosHydrationInFlight = false;
  }
}

function scheduleLazyPhotosHydration() {
  if (_photosHydrationTimer) clearTimeout(_photosHydrationTimer);
  _photosHydrationTimer = setTimeout(() => {
    _photosHydrationTimer = null;
    hydrateLazyPhotosInBackground();
  }, 200);
}

function applyInitialStatePayload(data, triggerAppShow = true) {
  if (!data || typeof data !== "object") return;
  Object.assign(State, data);
  State.facturacion = deduplicateCollectionById(State.facturacion, "id");
  State.salidas = deduplicateCollectionById(State.salidas, "id");
  State.ingresos = deduplicateCollectionById(State.ingresos, "id");
  State.traslados = deduplicateCollectionById(State.traslados, "id");
  if (!Array.isArray(State.pve) || State.pve.length === 0) {
    State.pve = [...DEFAULT_PVE];
  }
  if (!State.bajaRotacionDias || isNaN(parseInt(State.bajaRotacionDias, 10))) {
    State.bajaRotacionDias = 30;
  }
  invalidateInventoryCache();

  const snapshotObj = {};
  ['users', 'products', 'warehouses', 'pve', 'carriers', 'sellers', 'ingresos', 'salidas', 'traslados', 'reservas', 'facturacion', 'garantias'].forEach(k => {
    snapshotObj[k] = cloneStateCollection(State[k]);
  });
  previousStateSnapshot = snapshotObj;

  if (triggerAppShow && State.activeUser) {
    if (typeof showApp === 'function') showApp();
  } else if (!triggerAppShow) {
    const factMod = document.getElementById("module-facturacion");
    if (
      factMod &&
      !factMod.classList.contains("hidden") &&
      typeof editingFacturaId !== "undefined" &&
      !editingFacturaId &&
      !isViewingFacturaReadOnly &&
      !isExportingFactura &&
      typeof updateFacturacionHeader === "function"
    ) {
      updateFacturacionHeader();
    }
    const docsMod = document.getElementById("module-documentos");
    if (docsMod && !docsMod.classList.contains("hidden") && typeof renderDocumentsHistory === "function") {
      renderDocumentsHistory();
    }
    const stockMod = document.getElementById("module-stock");
    if (stockMod && !stockMod.classList.contains("hidden") && typeof renderStockProjectionsTable === "function") {
      renderStockProjectionsTable();
    }
    const stockBasicMod = document.getElementById("module-stock-basic");
    if (stockBasicMod && !stockBasicMod.classList.contains("hidden") && typeof renderStockBasicTable === "function") {
      renderStockBasicTable();
    }
  }

  scheduleLazyPhotosHydration();
}

async function fetchInitialState(triggerAppShow = true) {
  if (!triggerAppShow && _activeTransactionalWrites > 0) {
    return;
  }
  const epochAtStart = _localMutationEpoch;
  try {
    const res = await fetch('/api/init-state', { credentials: 'same-origin' });
    if (res.ok) {
      const data = await res.json();
      if (!triggerAppShow && (_activeTransactionalWrites > 0 || _localMutationEpoch !== epochAtStart)) {
        return;
      }
      applyInitialStatePayload(data, triggerAppShow);
    } else if (res.status === 401) {
      State.activeUser = null;
      if (typeof showLogin === 'function') showLogin();
    }
  } catch (error) {
    console.error("Error al cargar estado del backend:", error);
  }
}

async function checkAuthAndInit() {
  try {
    const res = await fetch('/api/auth/me?include_state=1', { credentials: 'same-origin' });
    if (res.ok) {
      const data = await res.json();
      State.activeUser = data.user;
      if (State.activeUser && (State.activeUser.mustChangePassword === true || State.activeUser.password === "2026TyM*")) {
        if (typeof showLogin === 'function') showLogin();
        if (typeof openChangePasswordModal === 'function') {
          openChangePasswordModal({
            mode: "first-login",
            identity: State.activeUser.username || State.activeUser.email,
            currentPassword: State.activeUser.password || "2026TyM*"
          });
        }
        return;
      }
      if (data.state) {
        applyInitialStatePayload(data.state, true);
      } else {
        await fetchInitialState(true);
      }
    } else {
      State.activeUser = null;
      if (typeof showLogin === 'function') showLogin();
    }
  } catch (err) {
    console.error("Auth check failed:", err);
    if (typeof showLogin === 'function') showLogin();
  }
}
checkAuthAndInit();

setInterval(() => {
  if (window.location.hostname !== 'localhost' && window.location.protocol !== 'file:') {
    fetchInitialState(false);
  }
}, 300000);

// --- CACHÉ DE ALTO RENDIMIENTO PARA STOCK, PRODUCTOS Y SERIALES (O(1)) ---
let _invCacheRevision = 1;
let _stockCacheData = null;
let _stockCacheBuiltAtRev = 0;
let _stockCacheCountsSig = "";
let _serialsBaseCache = null;
let _serialsBaseBuiltAtRev = 0;
let _serialsBaseCountsSig = "";
let _productBySkuMap = null;
let _productMapSig = "";

function getStateCountsSignature() {
  return `${(State.products || []).length}|${(State.warehouses || []).length}|${(State.ingresos || []).length}|${(State.traslados || []).length}|${(State.salidas || []).length}`;
}

function invalidateInventoryCache() {
  _invCacheRevision++;
  _stockCacheData = null;
  _serialsBaseCache = null;
  _productBySkuMap = null;
}

function getProductBySkuFast(sku) {
  const prods = State.products || [];
  const sig = `${_invCacheRevision}:${prods.length}`;
  if (!_productBySkuMap || _productMapSig !== sig) {
    _productBySkuMap = new Map();
    for (let i = 0; i < prods.length; i++) {
      const p = prods[i];
      if (p && p.sku) _productBySkuMap.set(p.sku, p);
    }
    _productMapSig = sig;
  }
  return _productBySkuMap.get(sku);
}

function refreshIconsIn(rootEl) {
  if (typeof lucide === "undefined") return;
  try {
    if (rootEl) {
      lucide.createIcons({ root: rootEl });
    } else {
      lucide.createIcons();
    }
  } catch (e) {
    lucide.createIcons();
  }
}

// --- CALCULADORES DE INVENTARIO EN TIEMPO REAL ---
function getLocalTodayYMD(refDate = null) {
  const d = refDate instanceof Date ? refDate : new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function normalizeInventoryDate(rawDate) {
  if (rawDate === null || rawDate === undefined || typeof rawDate === "boolean") return "";
  if (typeof rawDate === "number" && Number.isFinite(rawDate)) {
    const num = Math.trunc(rawDate);
    if (num >= 20000 && num <= 90000) {
      const excelEpochUtc = Date.UTC(1899, 11, 30) + num * 86400000;
      return new Date(excelEpochUtc).toISOString().slice(0, 10);
    }
  }
  const text = String(rawDate).trim();
  if (!text) return "";
  const head = text.split(/[T\s]/)[0].trim();
  if (/^\d{5}$/.test(head)) {
    const num = parseInt(head, 10);
    if (num >= 20000 && num <= 90000) {
      const excelEpochUtc = Date.UTC(1899, 11, 30) + num * 86400000;
      return new Date(excelEpochUtc).toISOString().slice(0, 10);
    }
  }
  const mYmd = head.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/);
  if (mYmd) {
    const y = parseInt(mYmd[1], 10);
    const mo = parseInt(mYmd[2], 10);
    const d = parseInt(mYmd[3], 10);
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return `${String(y).padStart(4, "0")}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
    }
  }
  const mDmy = head.match(/^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})$/);
  if (mDmy) {
    const p1 = parseInt(mDmy[1], 10);
    const p2 = parseInt(mDmy[2], 10);
    const y = parseInt(mDmy[3], 10);
    if (p2 >= 1 && p2 <= 12 && p1 >= 1 && p1 <= 31) {
      return `${String(y).padStart(4, "0")}-${String(p2).padStart(2, "0")}-${String(p1).padStart(2, "0")}`;
    }
    if (p1 >= 1 && p1 <= 12 && p2 >= 1 && p2 <= 31) {
      return `${String(y).padStart(4, "0")}-${String(p1).padStart(2, "0")}-${String(p2).padStart(2, "0")}`;
    }
  }
  return head.slice(0, 10);
}

function normalizeCreatedAtSortKey(rawCreated) {
  const s = String(rawCreated || "").trim();
  if (!s) return "";
  const ms = Date.parse(s);
  if (!Number.isNaN(ms)) {
    return new Date(ms).toISOString();
  }
  return s;
}

function extractItemCleanSerials(item) {
  if (!item || typeof item !== "object") return [];
  const extracted = [];
  if (Array.isArray(item.serials)) {
    item.serials.forEach(s => {
      const sc = String(s || "").trim();
      if (sc) extracted.push(sc);
    });
  } else if (typeof item.serials === "string" && item.serials.trim()) {
    item.serials.split(/[\n,;]+/).forEach(part => {
      const sc = part.trim();
      if (sc) extracted.push(sc);
    });
  }
  if (item.serial !== undefined && item.serial !== null && String(item.serial).trim()) {
    const scSingle = String(item.serial).trim();
    const upperSingle = scSingle.toUpperCase();
    if (!extracted.some(x => x.toUpperCase() === upperSingle)) {
      extracted.push(scSingle);
    }
  }
  const out = [];
  const seenUpper = new Set();
  for (let i = 0; i < extracted.length; i++) {
    const sc = extracted[i];
    const su = sc.toUpperCase();
    if (!seenUpper.has(su)) {
      seenUpper.add(su);
      out.push(sc);
    }
  }
  return out;
}

function isDamagedCondition(cond) {
  return String(cond || "")
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "") === "danado";
}

function extractDocNumericOrder(docId) {
  const m = String(docId || "").trim().match(/(\d+)$/);
  return m ? parseInt(m[1], 10) : 0;
}

function compareInventoryEvents(a, b) {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (a.numId !== b.numId) return a.numId - b.numId;
  return a.id < b.id ? -1 : (a.id > b.id ? 1 : 0);
}

// Calcula stock neto y seriales disponibles mediante libro mayor firmado por (sku, bodega, serial)
// en paridad exacta con `_compute_live_stock_and_serials` del backend.
function buildInventorySnapshot() {
  const sig = getStateCountsSignature();
  if (
    _stockCacheData &&
    _serialsBaseCache &&
    _stockCacheBuiltAtRev === _invCacheRevision &&
    _stockCacheCountsSig === sig &&
    _serialsBaseBuiltAtRev === _invCacheRevision &&
    _serialsBaseCountsSig === sig
  ) {
    return { stock: _stockCacheData, serials: _serialsBaseCache };
  }

  const stock = {}; // Estructura: { sku: { warehouse: qty } }
  const serials = Object.create(null); // Estructura: { sku: { warehouse: Set<serial> } }
  const serialBalances = Object.create(null); // Estructura: { sku: { warehouse: { serialUpper: balance } } }
  const serialDisplay = Object.create(null); // Estructura: { sku: { serialUpper: displaySerial } }

  const canonicalSkuByUpper = Object.create(null);
  const canonicalWhByLower = Object.create(null);

  (State.warehouses || []).forEach(w => {
    const wh = String(w || "").trim();
    if (wh && !canonicalWhByLower[wh.toLowerCase()]) {
      canonicalWhByLower[wh.toLowerCase()] = wh;
    }
  });

  (State.products || []).forEach(p => {
    if (!p || !p.sku) return;
    const sku = String(p.sku).trim();
    if (sku && !canonicalSkuByUpper[sku.toUpperCase()]) {
      canonicalSkuByUpper[sku.toUpperCase()] = sku;
    }
  });

  const resolveSku = (rawSku) => {
    const clean = String(rawSku || "").trim();
    if (!clean) return "";
    const u = clean.toUpperCase();
    if (!canonicalSkuByUpper[u]) canonicalSkuByUpper[u] = clean;
    return canonicalSkuByUpper[u];
  };

  const resolveWh = (rawWh) => {
    const clean = String(rawWh || "").trim();
    if (!clean) return "";
    const low = clean.toLowerCase();
    if (!canonicalWhByLower[low]) canonicalWhByLower[low] = clean;
    return canonicalWhByLower[low];
  };

  const ensureBucket = (sku, wh) => {
    if (!sku || !wh) return null;
    if (!stock[sku]) stock[sku] = {};
    if (stock[sku][wh] === undefined) stock[sku][wh] = 0;
    if (!serials[sku]) serials[sku] = Object.create(null);
    if (!serials[sku][wh]) serials[sku][wh] = new Set();
    if (!serialBalances[sku]) serialBalances[sku] = Object.create(null);
    if (!serialBalances[sku][wh]) serialBalances[sku][wh] = Object.create(null);
    if (!serialDisplay[sku]) serialDisplay[sku] = Object.create(null);
    return serialBalances[sku][wh];
  };

  // Inicializar productos y bodegas conocidos en 0
  (State.products || []).forEach(p => {
    if (!p || !p.sku) return;
    const sku = resolveSku(p.sku);
    if (!stock[sku]) stock[sku] = {};
    (State.warehouses || []).forEach(w => {
      const wh = resolveWh(w);
      if (wh && stock[sku][wh] === undefined) stock[sku][wh] = 0;
    });
  });

  // Unificar movimientos en línea cronológica idéntica al backend
  const events = [];
  (State.ingresos || []).forEach(doc => {
    if (!doc) return;
    events.push({
      date: normalizeInventoryDate(doc.date),
      createdAt: normalizeCreatedAtSortKey(doc.createdAt),
      priority: 0,
      numId: extractDocNumericOrder(doc.id),
      id: String(doc.id || ""),
      kind: "ingreso",
      doc
    });
  });
  (State.traslados || []).forEach(doc => {
    if (!doc) return;
    events.push({
      date: normalizeInventoryDate(doc.date),
      createdAt: normalizeCreatedAtSortKey(doc.createdAt),
      priority: 1,
      numId: extractDocNumericOrder(doc.id),
      id: String(doc.id || ""),
      kind: "traslado",
      doc
    });
  });
  (State.salidas || []).forEach(doc => {
    if (!doc) return;
    events.push({
      date: normalizeInventoryDate(doc.date),
      createdAt: normalizeCreatedAtSortKey(doc.createdAt),
      priority: 2,
      numId: extractDocNumericOrder(doc.id),
      id: String(doc.id || ""),
      kind: "salida",
      doc
    });
  });

  events.sort(compareInventoryEvents);

  events.forEach(ev => {
    const doc = ev.doc;
    if (!doc || !Array.isArray(doc.items)) return;

    if (ev.kind === "ingreso") {
      const wh = resolveWh(doc.warehouse);
      if (!wh || isDamagedCondition(doc.condition)) return; // Excluye dañados de stock Y seriales
      doc.items.forEach(item => {
        if (!item) return;
        const sku = resolveSku(item.sku);
        if (!sku) return;
        const whBal = ensureBucket(sku, wh);
        stock[sku][wh] += parseInt(item.qty || 0, 10) || 0;
        const itemSerials = extractItemCleanSerials(item);
        for (let i = 0; i < itemSerials.length; i++) {
          const sc = itemSerials[i];
          const sKey = sc.toUpperCase();
          serialDisplay[sku][sKey] = sc;
          let globalBal = 0;
          const skuWhs = Object.keys(serialBalances[sku]);
          for (let wIdx = 0; wIdx < skuWhs.length; wIdx++) {
            globalBal += serialBalances[sku][skuWhs[wIdx]][sKey] || 0;
          }
          if (globalBal < 1) {
            whBal[sKey] = (whBal[sKey] || 0) + 1;
          }
        }
      });
    } else if (ev.kind === "traslado") {
      const orig = resolveWh(doc.originWarehouse);
      const dest = resolveWh(doc.destWarehouse);
      doc.items.forEach(item => {
        if (!item) return;
        const sku = resolveSku(item.sku);
        if (!sku) return;
        const qty = parseInt(item.qty || 0, 10) || 0;
        const itemSerials = extractItemCleanSerials(item);
        if (orig) {
          const origBal = ensureBucket(sku, orig);
          stock[sku][orig] -= qty;
          for (let i = 0; i < itemSerials.length; i++) {
            const sc = itemSerials[i];
            const sKey = sc.toUpperCase();
            if (!serialDisplay[sku][sKey]) serialDisplay[sku][sKey] = sc;
            origBal[sKey] = (origBal[sKey] || 0) - 1;
          }
        }
        if (dest) {
          const destBal = ensureBucket(sku, dest);
          stock[sku][dest] += qty;
          for (let i = 0; i < itemSerials.length; i++) {
            const sc = itemSerials[i];
            const sKey = sc.toUpperCase();
            serialDisplay[sku][sKey] = sc;
            destBal[sKey] = (destBal[sKey] || 0) + 1;
          }
        }
      });
    } else if (ev.kind === "salida") {
      const docWh = resolveWh(doc.warehouse);
      doc.items.forEach(item => {
        if (!item) return;
        const sku = resolveSku(item.sku);
        const wh = resolveWh(item.warehouse || docWh);
        if (!sku || !wh) return;
        const whBal = ensureBucket(sku, wh);
        stock[sku][wh] -= parseInt(item.qty || 0, 10) || 0;
        const itemSerials = extractItemCleanSerials(item);
        for (let i = 0; i < itemSerials.length; i++) {
          const sc = itemSerials[i];
          const sKey = sc.toUpperCase();
          if (!serialDisplay[sku][sKey]) serialDisplay[sku][sKey] = sc;
          whBal[sKey] = (whBal[sKey] || 0) - 1;
        }
      });
    }
  });

  Object.keys(serialBalances).forEach(sku => {
    const dispMap = serialDisplay[sku] || Object.create(null);
    Object.keys(serialBalances[sku]).forEach(wh => {
      ensureBucket(sku, wh);
      const sMap = serialBalances[sku][wh];
      const activeSet = new Set();
      Object.keys(sMap).forEach(sKey => {
        if (sMap[sKey] > 0) {
          activeSet.add(dispMap[sKey] || sKey);
        }
      });
      serials[sku][wh] = activeSet;
    });
  });

  // Fuente única de verdad para productos ME: stock vendible = cantidad exacta de seriales sanos disponibles
  (State.products || []).forEach(p => {
    if (!p || !p.sku || p.category !== "ME") return;
    const sku = resolveSku(p.sku);
    const whNames = new Set([
      ...Object.keys(stock[sku] || {}),
      ...Object.keys(serials[sku] || {})
    ]);
    if (!stock[sku]) stock[sku] = {};
    whNames.forEach(wh => {
      stock[sku][wh] = serials[sku]?.[wh] ? serials[sku][wh].size : 0;
    });
  });

  _stockCacheData = stock;
  _stockCacheBuiltAtRev = _invCacheRevision;
  _stockCacheCountsSig = sig;
  _serialsBaseCache = serials;
  _serialsBaseBuiltAtRev = _invCacheRevision;
  _serialsBaseCountsSig = sig;
  return { stock, serials };
}

// Calcula el stock físico neto de cada producto agrupado por bodega (memoizado)
function getInventoryStock() {
  return buildInventorySnapshot().stock;
}

// --- CURRENCY & CBM HELPERS ---
function formatCurrency(val) {
  if (val === undefined || val === null || isNaN(val)) return "$ 0";
  // Si el usuario tiene rol con restricción monetaria, retornar enmascarado
  if (State.activeUser && (State.activeUser.role === "Ventas" || State.activeUser.role === "Visualización")) {
    return "$ ***.***";
  }
  const str = Math.round(val).toString();
  const formatted = str.replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  return `$ ${formatted}`;
}

// CBM = Alto(cm) * Ancho(cm) * Largo(cm) * Cantidad por caja / 1,000,000
function calculateProductCBM(h, w, l, boxQty = 1) {
  return (parseFloat(h) * parseFloat(w) * parseFloat(l) * parseInt(boxQty)) / 1000000;
}

// --- RELOJES GLOBALES ---
function getOffsetDate(date, offsetHours) {
  const utc = date.getTime() + (date.getTimezoneOffset() * 60000);
  return new Date(utc + (3600000 * offsetHours));
}

function formatTime(date) {
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatDate(date) {
  const months = [
    "Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio",
    "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"
  ];
  const dd = String(date.getDate()).padStart(2, '0');
  const mmmm = months[date.getMonth()];
  const yyyy = date.getFullYear();
  return `${dd} ${mmmm} ${yyyy}`;
}

function updateClocks() {
  const now = new Date();
  
  // Medellín (UTC -5)
  const medellinTime = getOffsetDate(now, -5);
  document.getElementById("clock-medellin-time").textContent = formatTime(medellinTime);
  document.getElementById("clock-medellin-date").textContent = formatDate(medellinTime);

  // China (UTC +8)
  const chinaTime = getOffsetDate(now, 8);
  document.getElementById("clock-china-time").textContent = formatTime(chinaTime);
  document.getElementById("clock-china-date").textContent = formatDate(chinaTime);
}

// --- CONTROL DE VISTAS Y AUTENTICACIÓN ---
document.getElementById("login-email").addEventListener("input", function() {
  const emailVal = this.value.trim().toLowerCase();
  const tip = document.getElementById("first-login-tip");
  
  if (emailVal === "admin@inventario.com" || emailVal === "admin") {
    tip.classList.remove("hidden");
  } else {
    tip.classList.add("hidden");
  }
});

document.getElementById("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const loginInput = document.getElementById("login-email").value.trim().toLowerCase();
  const pass = document.getElementById("login-password").value;
  
  const submitBtn = e.target.querySelector('button[type="submit"]');
  const originalText = submitBtn.textContent;
  submitBtn.textContent = "Iniciando sesión...";
  submitBtn.disabled = true;

  try {
    const res = await fetch('/api/auth/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ email: loginInput, password: pass, include_state: true })
    });
    
    if (res.ok) {
      const data = await res.json();
      State.activeUser = data.user;
      document.getElementById("first-login-tip").classList.add("hidden");
      submitBtn.textContent = originalText;
      submitBtn.disabled = false;

      if (data.user && (data.user.mustChangePassword === true || pass === "2026TyM*")) {
        openChangePasswordModal({
          mode: "first-login",
          identity: data.user.username || data.user.email,
          currentPassword: pass
        });
        return;
      }

      if (data.state) {
        applyInitialStatePayload(data.state, true);
      } else {
        await fetchInitialState(true);
      }
    } else {
      const errorBlock = document.getElementById("login-error");
      errorBlock.classList.remove("hidden");
      setTimeout(() => errorBlock.classList.add("hidden"), 4000);
      submitBtn.textContent = originalText;
      submitBtn.disabled = false;
    }
  } catch(error) {
    console.error("Error en login:", error);
    submitBtn.textContent = originalText;
    submitBtn.disabled = false;
  }
});

function clearAllTransientUserDrafts() {
  if (typeof editingFacturaId !== "undefined") editingFacturaId = null;
  if (typeof isViewingFacturaReadOnly !== "undefined") isViewingFacturaReadOnly = false;
  if (typeof currentFacturaType !== "undefined") currentFacturaType = "Cotización";
  if (typeof facturacionItems !== "undefined") facturacionItems = [];
  if (typeof currentFacturaIdempotencyKey !== "undefined") {
    currentFacturaIdempotencyKey = generateIdempotencyKey();
  }
  if (typeof resetFacturacionForm === "function" && document.getElementById("form-facturacion")) {
    try { resetFacturacionForm(); } catch (e) {}
  }

  if (typeof resetVentaFacturaModalState === "function") {
    try { resetVentaFacturaModalState(); } catch (e) {}
  } else {
    if (typeof _pendingVentaFacturaDraft !== "undefined") _pendingVentaFacturaDraft = null;
    if (typeof _vfModalItems !== "undefined") _vfModalItems = [];
    if (typeof _currentVentaFacturaIdempotencyKey !== "undefined") _currentVentaFacturaIdempotencyKey = null;
    const vfModal = document.getElementById("modal-venta-factura");
    if (vfModal) vfModal.classList.add("hidden");
    const vfForm = document.getElementById("form-venta-factura");
    if (vfForm) vfForm.reset();
  }

  if (typeof currentExitItems !== "undefined") currentExitItems = [];
  if (typeof _currentExitIdempotencyKey !== "undefined") {
    _currentExitIdempotencyKey = generateIdempotencyKey();
  }
  if (typeof selectedSerialsSet !== "undefined" && selectedSerialsSet) selectedSerialsSet.clear();
  if (typeof availableSerialsForSelection !== "undefined") availableSerialsForSelection = [];
  if (typeof resetStockExitForm === "function" && document.getElementById("form-stock-exit")) {
    try { resetStockExitForm(); } catch (e) {}
  }
  if (typeof currentEntryItems !== "undefined") currentEntryItems = [];
  if (typeof currentTransferItems !== "undefined") currentTransferItems = [];
  if (typeof _currentReservaShipIdempotencyKey !== "undefined") _currentReservaShipIdempotencyKey = null;
}

document.getElementById("logout-btn").addEventListener("click", async () => {
  try {
    await fetch('/api/auth/logout', { method: 'POST', credentials: 'same-origin' });
  } catch(e) {}
  State.activeUser = null;
  localStorage.removeItem("inv360_active_user");
  clearAllTransientUserDrafts();
  showLogin();
});

function showLogin() {
  clearAllTransientUserDrafts();
  document.getElementById("login-container").classList.remove("hidden");
  document.getElementById("app-container").classList.add("hidden");
}

let _clocksIntervalId = null;
let _appCoreInitialized = false;
let _initialAppRendered = false;
let _deferredIconsHydrated = false;

function showApp() {
  _initialAppRendered = true;
  document.getElementById("login-container").classList.add("hidden");
  document.getElementById("app-container").classList.remove("hidden");

  // Colocar datos del usuario activo
  document.getElementById("user-display-name").textContent = State.activeUser.name;
  document.getElementById("user-display-role").textContent = State.activeUser.role;
  const avatarEl = document.getElementById("user-avatar");
  if (avatarEl) {
    avatarEl.src = hasRenderablePhoto(State.activeUser.photo)
      ? State.activeUser.photo
      : "https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?q=80&w=256&auto=format&fit=crop";
  }

  // Filtrar visibilidad del menú por rol
  applyRolePermissions();

  // Actualizar widgets de cabecera sin renderizar dos veces el Dashboard
  updateSummaryWidget();
  initDocsPveFilter();

  // Iniciar timer de relojes una sola vez
  updateClocks();
  if (!_clocksIntervalId) {
    _clocksIntervalId = setInterval(updateClocks, 1000);
  }

  // Registrar listeners de navegación, menú lateral y módulos una sola vez
  if (!_appCoreInitialized) {
    initNavigation();
    initAutoHideSidebar();
    initModules();
    refreshIconsIn(document.getElementById("app-sidebar"));
    refreshIconsIn(document.querySelector(".main-header"));
    _appCoreInitialized = true;
  }

  // Establecer página principal (onModuleOpen renderiza el módulo activo una única vez)
  const role = State.activeUser.role;
  if (role !== "Administrador") {
    const ventasNav = document.querySelector(".sidebar-nav .nav-item[data-target='module-salida']");
    if (ventasNav && !ventasNav.classList.contains("hidden")) {
      ventasNav.click();
    } else {
      const firstVisibleNav = document.querySelector(".sidebar-nav .nav-item:not(.hidden)");
      if (firstVisibleNav) firstVisibleNav.click();
    }
  } else {
    const dashboardNav = document.querySelector(".sidebar-nav .nav-item[data-target='module-dashboard']");
    if (dashboardNav) dashboardNav.click();
  }

  if (!_deferredIconsHydrated) {
    _deferredIconsHydrated = true;
    const scheduleIdle = window.requestIdleCallback || ((cb) => setTimeout(cb, 350));
    scheduleIdle(() => {
      if (typeof lucide !== "undefined") lucide.createIcons();
    });
  }
}

function applyRolePermissions() {
  const role = State.activeUser.role;
  const navItems = document.querySelectorAll(".sidebar-nav .nav-item");

  navItems.forEach(item => {
    const target = item.getAttribute("data-target");
    let isVisible = true;

    if (role === "Ventas") {
      // Ventas: Salida Mercancía, Dashboard, Stock Global, Stock, Baja Rotación, Documentos Creados, Rótulos, Facturación
      const allowed = ["module-dashboard", "module-salida", "module-stock", "module-stock-basic", "module-baja-rotacion", "module-documentos", "module-rotulos", "module-facturacion"];
      isVisible = allowed.includes(target);
    } else if (role === "Visualización") {
      // Visualización: Dashboard, Stock Global, Stock, Baja Rotación, Facturación
      const allowed = ["module-dashboard", "module-stock", "module-stock-basic", "module-baja-rotacion", "module-facturacion"];
      isVisible = allowed.includes(target);
    } else if (role === "Personalizado") {
      // Personalizado: según perms configurados
      const perms = State.activeUser.perms || [];
      isVisible = perms.includes(target);
    }

    if (isVisible) {
      item.classList.remove("hidden");
    } else {
      item.classList.add("hidden");
    }
  });

  // Habilitar o deshabilitar pestañas internas en Creación (solo admin)
  if (role !== "Administrador") {
    // Si no es admin y de casualidad accede por rol personalizado, bloquear creación de usuarios
    const userTabHeader = document.querySelector(".tab-btn[data-tab='tab-usuarios']");
    if (userTabHeader) userTabHeader.classList.add("hidden");
  } else {
    const userTabHeader = document.querySelector(".tab-btn[data-tab='tab-usuarios']");
    if (userTabHeader) userTabHeader.classList.remove("hidden");
  }

  // Si el rol activo no tiene acceso al módulo seleccionado actual, redireccionar a Dashboard
  const activeNavItem = document.querySelector(".sidebar-nav .nav-item.active");
  if (activeNavItem && activeNavItem.classList.contains("hidden")) {
    const dashboardNav = document.querySelector(".sidebar-nav .nav-item[data-target='module-dashboard']");
    if (dashboardNav) dashboardNav.click();
  }
}

// --- SISTEMA DE NAVEGACIÓN ---
function initNavigation() {
  const navItems = document.querySelectorAll(".sidebar-nav .nav-item");
  const modules = document.querySelectorAll(".app-module");

  navItems.forEach(item => {
    item.onclick = function() {
      navItems.forEach(i => i.classList.remove("active"));
      this.classList.add("active");

      const target = this.getAttribute("data-target");
      modules.forEach(m => m.classList.add("hidden"));
      
      const targetModule = document.getElementById(target);
      if (targetModule) {
        targetModule.classList.remove("hidden");
        // Disparar recargas específicas de módulo
        onModuleOpen(target);
      }
      if (window.innerWidth <= 1024) {
        const sb = document.getElementById("app-sidebar");
        const bd = document.getElementById("sidebar-backdrop");
        if (sb) sb.classList.add("sidebar-collapsed");
        if (bd) bd.classList.add("hidden");
      } else if (typeof collapseSidebarIfAutoHide === "function") {
        collapseSidebarIfAutoHide(180);
      }
    };
  });
}

function onModuleOpen(moduleId) {
  if (moduleId === "module-dashboard") {
    initDashboardFilters();
    renderDashboardCharts();
  } else if (moduleId === "module-creacion") {
    renderProductsList();
    renderWarehouseList();
    renderPveList();
    renderCarriersList();
    renderUsersList();
    renderSellersList();
  } else if (moduleId === "module-ingreso") {
    resetStockEntryForm();
  } else if (moduleId === "module-salida") {
    resetStockExitForm();
  } else if (moduleId === "module-traslado") {
    resetStockTransferForm();
  } else if (moduleId === "module-pedido") {
    renderSimulationTable();
  } else if (moduleId === "module-stock") {
    initStockFilters();
    renderStockProjectionsTable();
  } else if (moduleId === "module-stock-basic") {
    initStockBasicFilters();
    renderStockBasicTable();
  } else if (moduleId === "module-baja-rotacion") {
    initBajaRotacionModule();
  } else if (moduleId === "module-documentos") {
    renderDocumentsHistory();
  } else if (moduleId === "module-reservas") {
    initReservasModule();
  } else if (moduleId === "module-garantias") {
    initGarantiasModule();
  } else if (moduleId === "module-pedidos-accesorios") {
    initPedidosAccesoriosModule();
  } else if (moduleId === "module-rotulos") {
    initRotulosModule();
    if (typeof syncRotuloPreviewScale === "function") {
      requestAnimationFrame(syncRotuloPreviewScale);
    }
  } else if (moduleId === "module-facturacion") {
    if (editingFacturaId || isViewingFacturaReadOnly) {
      resetFacturacionForm();
    }
    initFacturacionModule();
    if (typeof syncFacturaPreviewScale === "function") {
      requestAnimationFrame(syncFacturaPreviewScale);
    }
  }
  
  // Re-iniciar iconos de Lucide solo dentro del módulo activo para máxima velocidad
  refreshIconsIn(document.getElementById(moduleId));
}

// --- ACTUALIZACIÓN SUMMARY HEADER ---
function updateSummaryWidget() {
  const stockData = getInventoryStock();
  
  // Total Productos registrados
  const totalProducts = State.products.length;
  document.getElementById("summary-total-products").textContent = totalProducts;

  // Bodegas activas
  const totalWarehouses = State.warehouses.length;
  document.getElementById("summary-total-warehouses").textContent = totalWarehouses;

  // Stock físico total
  let totalStockUnits = 0;
  const whStocks = {}; // w -> qty
  const catStocks = { "T&M": 0, "ME": 0, "Accesorios ME": 0 };

  State.products.forEach(p => {
    State.warehouses.forEach(w => {
      const qty = stockData[p.sku]?.[w] || 0;
      totalStockUnits += qty;
      whStocks[w] = (whStocks[w] || 0) + qty;
      catStocks[p.category] = (catStocks[p.category] || 0) + qty;
    });
  });

  document.getElementById("summary-total-stock").textContent = totalStockUnits.toLocaleString();

  // Renderizar la lista de hover del resumen
  const whListHTML = Object.entries(whStocks).map(([w, q]) => `
    <li><span>${w}</span> <span class="val">${q.toLocaleString()} uds</span></li>
  `).join("");
  document.getElementById("summary-dropdown-warehouses-list").innerHTML = whListHTML;

  const catListHTML = Object.entries(catStocks).map(([c, q]) => `
    <li><span>${c}</span> <span class="val">${q.toLocaleString()} uds</span></li>
  `).join("");
  document.getElementById("summary-dropdown-categories-list").innerHTML = catListHTML;
}

// --- MODULO: CREACIÓN ---
function initModules() {
  initInfoProductosModule();
  // Tabs internas Creación
  const tabs = document.querySelectorAll("#module-creacion .tab-btn");
  tabs.forEach(tab => {
    tab.onclick = function() {
      tabs.forEach(t => t.classList.remove("active"));
      this.classList.add("active");

      const targetTab = this.getAttribute("data-tab");
      const panels = document.querySelectorAll("#module-creacion .tab-panel");
      panels.forEach(p => p.classList.remove("active"));
      document.getElementById(targetTab).classList.add("active");

      if (targetTab === "tab-productos") renderProductsList();
      else if (targetTab === "tab-bodegas") renderWarehouseList();
      else if (targetTab === "tab-puntos-venta") renderPveList();
      else if (targetTab === "tab-transportadoras") renderCarriersList();
      else if (targetTab === "tab-usuarios") renderUsersList();
      else if (targetTab === "tab-vendedores") renderSellersList();
    };
  });

  // Foto base64
  const photoInput = document.getElementById("prod-photo-file");
  const photoPreview = document.getElementById("prod-photo-preview");
  const deletePhotoBtn = document.getElementById("btn-delete-photo");

  document.getElementById("btn-import-photo").onclick = () => photoInput.click();

  photoInput.onchange = async function(e) {
    const file = e.target.files[0];
    if (file) {
      try {
        productPhotoBase64 = await compressImageToBase64(file);
        photoPreview.innerHTML = `<img src="${productPhotoBase64}" alt="Preview">`;
        deletePhotoBtn.classList.remove("hidden");
      } catch (err) {
        console.error("Error al procesar foto del producto:", err);
        showCustomAlert("❌ Error al procesar la foto del producto: " + err.message);
      }
    }
  };

  deletePhotoBtn.onclick = function() {
    productPhotoBase64 = "";
    photoPreview.innerHTML = `<span class="no-photo-text">Sin Foto</span>`;
    photoInput.value = "";
    this.classList.add("hidden");
  };

  // Auto cubicaje CBM
  const pHeight = document.getElementById("prod-height");
  const pWidth = document.getElementById("prod-width");
  const pLength = document.getElementById("prod-length");
  const pCbmDisp = document.getElementById("prod-cbm-display");

  function refreshFormCbm() {
    const h = parseFloat(pHeight.value) || 0;
    const w = parseFloat(pWidth.value) || 0;
    const l = parseFloat(pLength.value) || 0;
    const boxQty = parseInt(document.getElementById("prod-box-qty").value) || 1;
    const cbm = calculateProductCBM(h, w, l, boxQty);
    pCbmDisp.value = `${cbm.toFixed(6)} m³`;
  }
  pHeight.addEventListener("input", refreshFormCbm);
  pWidth.addEventListener("input", refreshFormCbm);
  pLength.addEventListener("input", refreshFormCbm);
  document.getElementById("prod-box-qty").addEventListener("input", refreshFormCbm);

  function resetProductFormState() {
    editingProductSku = null;
    productPhotoBase64 = "";
    const formEl = document.getElementById("form-create-product");
    if (formEl) formEl.reset();
    photoPreview.innerHTML = `<span class="no-photo-text">Sin Foto</span>`;
    photoInput.value = "";
    deletePhotoBtn.classList.add("hidden");
    pCbmDisp.value = "0.000000 m³";
    const titleEl = document.getElementById("prod-form-title");
    if (titleEl) titleEl.textContent = "Nuevo Producto";
    const saveBtn = document.getElementById("btn-save-product");
    if (saveBtn) saveBtn.innerHTML = `<i data-lucide="save"></i> Guardar Producto`;
    const cancelBtn = document.getElementById("btn-cancel-edit-product");
    if (cancelBtn) cancelBtn.classList.add("hidden");
    refreshIconsIn(formEl);
  }

  const btnCancelEditProd = document.getElementById("btn-cancel-edit-product");
  if (btnCancelEditProd) {
    btnCancelEditProd.addEventListener("click", () => {
      resetProductFormState();
      showToast("Edición de producto cancelada", "info");
    });
  }

  function validateProductUniquenessClient(newSku, newBarcode, excludeSku = null) {
    const normNewSku = String(newSku || "").trim().toUpperCase();
    const normBarcode = String(newBarcode || "").trim();
    const normExclude = excludeSku ? String(excludeSku).trim().toUpperCase() : null;

    for (let i = 0; i < State.products.length; i++) {
      const p = State.products[i];
      if (!p) continue;
      const pSkuUpper = String(p.sku || "").trim().toUpperCase();
      if (normExclude && pSkuUpper === normExclude) continue;

      if (pSkuUpper === normNewSku) {
        return `El SKU "${normNewSku}" ya pertenece a otro producto registrado (${p.name}).`;
      }
      const pBarcode = String(p.barcode || "").trim();
      if (normBarcode && pBarcode && pBarcode === normBarcode) {
        return `El código EAN "${normBarcode}" ya está asignado al producto "${p.name}" (${p.sku}).`;
      }
    }
    return "";
  }

  function propagateProductUpdateInMemory(prevProd, updatedProd) {
    const oldSkuUpper = String(prevProd.sku || "").trim().toUpperCase();
    const oldName = String(prevProd.name || "").trim();
    const oldBarcode = String(prevProd.barcode || "").trim();
    const newSku = updatedProd.sku;
    const newName = updatedProd.name;
    const newCategory = updatedProd.category;
    const newBarcode = String(updatedProd.barcode || "").trim();

    // 1. Ingresos, Salidas y Traslados
    [State.ingresos, State.salidas, State.traslados].forEach((docList, listIdx) => {
      (docList || []).forEach(doc => {
        if (!doc) return;
        if (Array.isArray(doc.items)) {
          doc.items.forEach(it => {
            if (it && String(it.sku || "").trim().toUpperCase() === oldSkuUpper) {
              it.sku = newSku;
              it.name = newName;
              if (newCategory) it.category = newCategory;
            }
          });
        }
        // Salidas T&M que guardan EAN en doc.ean
        if (listIdx === 1 && oldBarcode && newBarcode && oldBarcode !== newBarcode && doc.ean && String(doc.ean).includes(oldBarcode)) {
          doc.ean = String(doc.ean)
            .split(",")
            .map(part => part.trim() === oldBarcode ? newBarcode : part.trim())
            .join(", ");
        }
      });
    });

    // 2. Reservas
    (State.reservas || []).forEach(res => {
      if (res && String(res.sku || "").trim().toUpperCase() === oldSkuUpper) {
        res.sku = newSku;
        if (newCategory !== "ME" && oldBarcode && res.shipEan === oldBarcode && newBarcode !== oldBarcode) {
          res.shipEan = newBarcode;
        }
      }
    });

    // 3. Garantías (producto principal y piezas Accesorios ME)
    (State.garantias || []).forEach(gar => {
      if (!gar) return;
      if (String(gar.sku || "").trim().toUpperCase() === oldSkuUpper) {
        gar.sku = newSku;
        if (gar.type === "tym" && oldBarcode && gar.ean === oldBarcode && newBarcode !== oldBarcode) {
          gar.ean = newBarcode;
        }
      }
      if (Array.isArray(gar.pieces)) {
        let hasPiece = false;
        gar.pieces.forEach(pc => {
          if (pc && String(pc.pieceSku || "").trim().toUpperCase() === oldSkuUpper) {
            pc.pieceSku = newSku;
            hasPiece = true;
          }
        });
        if (hasPiece && gar.observaciones) {
          const oldTag = `[${prevProd.sku} - ${oldName}]`;
          const newTag = `[${newSku} - ${newName}]`;
          gar.observaciones = String(gar.observaciones).split(oldTag).join(newTag);
        }
      }
    });

    // 4. Pedidos Accesorios, Rótulos y Simulaciones guardadas
    (State.pedidosAccesorios || []).forEach(ped => {
      if (ped && Array.isArray(ped.items)) {
        ped.items.forEach(pit => {
          if (!pit) return;
          if (String(pit.accesorioSku || "").trim().toUpperCase() === oldSkuUpper) {
            pit.accesorioSku = newSku;
          }
          if (String(pit.garantiasSku || "").trim().toUpperCase() === oldSkuUpper) {
            pit.garantiasSku = newSku;
            if (oldBarcode && pit.garantiasEan === oldBarcode && newBarcode !== oldBarcode) {
              pit.garantiasEan = newBarcode;
            }
          }
        });
      }
    });

    (State.rotulos || []).forEach(rot => {
      if (rot && String(rot.sku || "").trim().toUpperCase() === oldSkuUpper) {
        rot.sku = newSku;
        rot.prodName = newName;
      }
    });

    (State.simulations || []).forEach(sim => {
      if (sim && Array.isArray(sim.items)) {
        sim.items.forEach(sit => {
          if (sit && String(sit.sku || "").trim().toUpperCase() === oldSkuUpper) {
            sit.sku = newSku;
            sit.name = newName;
          }
        });
      }
    });

    // 5. Carritos temporales en curso (Ingreso, Salida, Traslado, Simulador)
    [currentEntryItems, currentExitItems, currentTransferItems].forEach(cart => {
      if (Array.isArray(cart)) {
        cart.forEach(it => {
          if (it && String(it.sku || "").trim().toUpperCase() === oldSkuUpper) {
            it.sku = newSku;
            it.name = newName;
            if (newCategory) it.category = newCategory;
          }
        });
      }
    });

    if (typeof currentSimItems !== "undefined" && Array.isArray(currentSimItems)) {
      const cbmUnit = calculateProductCBM(updatedProd.height, updatedProd.width, updatedProd.length, updatedProd.boxQty);
      const bQty = parseInt(updatedProd.boxQty, 10) || 1;
      const uWeight = parseFloat(updatedProd.weight) || 0;
      currentSimItems.forEach(sit => {
        if (sit && String(sit.sku || "").trim().toUpperCase() === oldSkuUpper) {
          sit.sku = newSku;
          sit.name = newName;
          sit.boxQty = bQty;
          sit.cbmPerBox = cbmUnit * bQty;
          sit.unitWeightKg = uWeight;
          sit.boxesReq = Math.ceil((sit.qtyRequested || 0) / bQty);
          sit.totalCbm = sit.boxesReq * sit.cbmPerBox;
        }
      });
    }

    // 6. Sincronizar previousStateSnapshot para mantener coherencia con el backend atómico
    if (previousStateSnapshot) {
      ['products', 'ingresos', 'salidas', 'traslados', 'reservas', 'garantias'].forEach(k => {
        previousStateSnapshot[k] = JSON.parse(JSON.stringify(State[k] || []));
      });
    }

    invalidateInventoryCache();

    // 7. Refrescar selectores de formularios si existen (sin alterar documentos históricos de Facturación)
    if (typeof populateRotuloDynamicOptions === "function") populateRotuloDynamicOptions();
    if (typeof updateDashboardProductFilterOptions === "function") updateDashboardProductFilterOptions();
    if (typeof updateStockGlobalProductOptions === "function") updateStockGlobalProductOptions();
    if (!editingFacturaId && !isViewingFacturaReadOnly && typeof renderFacturacionItems === "function") {
      facturacionItems.forEach(fi => {
        if ((!fi.rowType || fi.rowType === "catalog") && fi.desc && fi.desc.trim().toUpperCase() === oldName.toUpperCase()) {
          fi.desc = newName;
        }
      });
      renderFacturacionItems();
      updatePrintTemplate();
    }
  }

  // Formulario Crear / Actualizar Producto
  document.getElementById("form-create-product").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (isSubmittingProduct) return;
    
    const sku = document.getElementById("prod-sku").value.trim().toUpperCase();
    const barcode = document.getElementById("prod-barcode").value.trim();
    const name = document.getElementById("prod-name").value.trim();
    if (!sku || !name) {
      showCustomAlert("El SKU y el Nombre del producto son obligatorios.");
      return;
    }

    const uniquenessErr = validateProductUniquenessClient(sku, barcode, editingProductSku);
    if (uniquenessErr) {
      showCustomAlert(uniquenessErr, "warning");
      return;
    }
    
    isSubmittingProduct = true;
    const submitBtn = e.target.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;

    const category = document.getElementById("prod-category").value;
    const height = parseFloat(pHeight.value) || 0;
    const width = parseFloat(pWidth.value) || 0;
    const length = parseFloat(pLength.value) || 0;
    const boxQty = parseInt(document.getElementById("prod-box-qty").value) || 1;
    const weight = parseFloat(document.getElementById("prod-weight").value) || 0;

    try {
      if (editingProductSku) {
        const existIndex = State.products.findIndex(p => String(p.sku || "").trim().toUpperCase() === editingProductSku.trim().toUpperCase());
        const prevProd = existIndex > -1 ? { ...State.products[existIndex] } : { sku: editingProductSku };
        const updatedProductPayload = {
          ...prevProd,
          sku,
          barcode,
          name,
          category,
          height,
          width,
          length,
          boxQty,
          weight,
          photo: productPhotoBase64
        };

        const resp = await fetch('/api/products/update-consistent', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            old_sku: editingProductSku,
            product: updatedProductPayload
          })
        });

        const respData = await resp.json().catch(() => ({}));
        if (!resp.ok) {
          showCustomAlert(respData.error || "No fue posible actualizar el producto en la base de datos.", "error");
          return;
        }

        const savedProd = respData.product || updatedProductPayload;
        if (existIndex > -1) {
          State.products[existIndex] = savedProd;
        } else {
          State.products.push(savedProd);
        }

        propagateProductUpdateInMemory(prevProd, savedProd);
        updateSummaryWidget();
        renderProductsList(document.getElementById("search-products-list")?.value.trim() || "");
        resetProductFormState();
        showCustomAlert("✅ Producto actualizado y sincronizado en el sistema correctamente.", "success");
      } else {
        const newProd = { sku, barcode, name, category, height, width, length, boxQty, weight, photo: productPhotoBase64 };
        State.products.push(newProd);
        invalidateInventoryCache();
        State.save(['products']);
        updateSummaryWidget();
        renderProductsList(document.getElementById("search-products-list")?.value.trim() || "");
        resetProductFormState();
        showCustomAlert("✅ Producto guardado correctamente.", "success");
      }
    } catch (err) {
      console.error("Error al guardar producto:", err);
      showCustomAlert("Ocurrió un error de conexión al guardar el producto.", "error");
    } finally {
      setTimeout(() => {
        if (submitBtn) submitBtn.disabled = false;
        isSubmittingProduct = false;
      }, 300);
    }
  });

  // Buscar en lista de productos
  document.getElementById("search-products-list").addEventListener("input", function() {
    renderProductsList(this.value.trim());
  });

  // Crear Bodega
  document.getElementById("form-create-warehouse").addEventListener("submit", (e) => {
    e.preventDefault();
    const whName = document.getElementById("wh-name").value.trim();
    if (whName && !State.warehouses.includes(whName)) {
      State.warehouses.push(whName);
      State.save();
      updateSummaryWidget();
      renderWarehouseList();
      e.target.reset();
    }
  });

  // Crear / Editar Transportadora
  document.getElementById("form-create-carrier").addEventListener("submit", (e) => {
    e.preventDefault();
    const cName = document.getElementById("carrier-name").value.trim();
    const editName = document.getElementById("carrier-edit-name").value;

    if (!cName) return;

    if (editName) {
      // Editar
      if (cName !== editName && State.carriers.includes(cName)) {
        showCustomAlert("Esta transportadora ya se encuentra registrada.");
        return;
      }
      const idx = State.carriers.indexOf(editName);
      if (idx > -1) {
        State.carriers[idx] = cName;
        
        // Actualizar salidas históricas que usaban esta transportadora para consistencia
        State.salidas.forEach(doc => {
          if (doc.carrier === editName) {
            doc.carrier = cName;
          }
        });
        
        showCustomAlert("Transportadora actualizada con éxito.");
      }
    } else {
      // Registrar nueva
      if (State.carriers.includes(cName)) {
        showCustomAlert("Esta transportadora ya se encuentra registrada.");
        return;
      }
      State.carriers.push(cName);
      showCustomAlert("Transportadora registrada correctamente.");
    }

    State.save();
    renderCarriersList();
    e.target.reset();
    
    // Resetear formulario a su estado de registro
    document.getElementById("carrier-edit-name").value = "";
    document.getElementById("carrier-form-title").textContent = "Parametrizar Transportadora";
    document.getElementById("btn-save-carrier").innerHTML = `<i data-lucide="plus"></i> Registrar`;
    lucide.createIcons();
  });

  // Registrar / Editar Punto de Venta
  document.getElementById("form-create-pve").addEventListener("submit", (e) => {
    e.preventDefault();
    const name = document.getElementById("pve-name").value.trim();
    const editName = document.getElementById("pve-edit-name").value;

    if (!name) return;

    if (editName) {
      // Editar
      if (name !== editName && State.pve.includes(name)) {
        showCustomAlert("Este punto de venta ya se encuentra registrado.");
        return;
      }
      const idx = State.pve.indexOf(editName);
      if (idx > -1) {
        State.pve[idx] = name;
        
        // Actualizar salidas históricas que usaban este PVE para consistencia
        State.salidas.forEach(doc => {
          if (doc.pve === editName) {
            doc.pve = name;
          }
        });
        
        showCustomAlert("Punto de venta actualizado con éxito.");
      }
    } else {
      // Registrar nuevo
      if (State.pve.includes(name)) {
        showCustomAlert("Este punto de venta ya se encuentra registrado.");
        return;
      }
      State.pve.push(name);
      showCustomAlert("Punto de venta registrado correctamente.");
    }

    State.save();
    renderPveList();
    updateExitPveOptions();
    initDashboardFilters();
    initDocsPveFilter();
    e.target.reset();
    
    // Resetear formulario a su estado de registro
    document.getElementById("pve-edit-name").value = "";
    document.getElementById("pve-form-title").textContent = "Registrar Punto de Venta";
    document.getElementById("btn-save-pve").innerHTML = `<i data-lucide="plus"></i> Registrar`;
    lucide.createIcons();
  });

  // Backup Automático Settings
  const backupForm = document.getElementById("form-backup-settings");
  backupForm.querySelector("#backup-frequency").value = State.backup.frequency;
  backupForm.querySelector("#backup-time").value = State.backup.time || "02:00";
  backupForm.querySelector("#backup-emails").value = State.backup.emails;

  // Cargar historial simulado inicial si está vacío
  if (State.backupsLog.length === 0) {
    const today = new Date();
    const backupTime = State.backup.time || "02:00";
    for (let i = 3; i >= 1; i--) {
      const pastDate = new Date();
      pastDate.setDate(today.getDate() - (i * 30)); // Aproximadamente cada mes
      State.backupsLog.push({
        id: `BCK-${Math.random().toString(36).substr(2, 9).toUpperCase()}`,
        date: pastDate.toISOString().split("T")[0] + " " + backupTime + ":00",
        frequency: State.backup.frequency || "Mensual",
        emails: State.backup.emails || "operaciones@tecnologiaymovilidad.com",
        filename: `backup_inv360_${pastDate.toISOString().split("T")[0]}.json`,
        status: "Enviado con éxito"
      });
    }
    State.save();
  }
  renderBackupsTable();

  backupForm.addEventListener("submit", (e) => {
    e.preventDefault();
    State.backup.frequency = document.getElementById("backup-frequency").value;
    State.backup.time = document.getElementById("backup-time").value;
    State.backup.emails = document.getElementById("backup-emails").value.trim();
    State.save();
    showCustomAlert("✅ Configuración de backup guardada.");
  });

  // Ejecutar backup manual ahora
  document.getElementById("btn-trigger-backup").onclick = function() {
    const freq = document.getElementById("backup-frequency").value;
    const emails = document.getElementById("backup-emails").value.trim();

    if (!emails) {
      showCustomAlert("Por favor configure al menos un correo electrónico.");
      return;
    }

    const todayStr = new Date().toISOString().replace("T", " ").substr(0, 19);
    const dateFileStr = new Date().toISOString().split("T")[0];
    const filename = `backup_inv360_${dateFileStr}.json`;

    State.backupsLog.push({
      id: `BCK-${Math.random().toString(36).substr(2, 9).toUpperCase()}`,
      date: todayStr,
      frequency: freq,
      emails: emails,
      filename: filename,
      status: "Enviado con éxito"
    });
    State.save();

    renderBackupsTable();
    downloadSystemBackup(filename);
    showCustomAlert("✅ Backup manual ejecutado con éxito. Se ha descargado el archivo JSON y simulado el envío a los destinatarios.");
  };

  // Restaurar Backup Manual
  const btnRestoreBackup = document.getElementById("btn-restore-backup");
  const fileRestoreBackup = document.getElementById("file-restore-backup");
  
  if (btnRestoreBackup && fileRestoreBackup) {
    btnRestoreBackup.addEventListener("click", async () => {
      if (await showCustomConfirm("⚠️ ADVERTENCIA CRÍTICA: Restaurar un backup sobrescribirá TODA la base de datos actual y eliminará cualquier información ingresada posteriormente a la fecha del backup. ¿Estás absolutamente seguro de continuar?")) {
        fileRestoreBackup.click();
      }
    });

    fileRestoreBackup.addEventListener("change", (e) => {
      const file = e.target.files[0];
      if (!file) return;

      const reader = new FileReader();
      reader.onload = async function(event) {
        try {
          const restoredData = JSON.parse(event.target.result);
          
          // Validación básica de que es un backup válido del sistema
          if (!restoredData.users || !restoredData.products || !restoredData.warehouses) {
            showCustomAlert("❌ El archivo seleccionado no parece ser un backup válido del sistema Inventario 360°.");
            return;
          }

          // Fusionar y reemplazar
          Object.assign(State, restoredData);
          
          // Enviar al servidor para forzar el borrado y reescritura en base de datos
          State.save();
          
          showCustomAlert("✅ Backup restaurado exitosamente en la base de datos. El sistema se reiniciará para aplicar los cambios.");
          window.location.reload();
          
        } catch (error) {
          console.error("Error procesando archivo de backup:", error);
          showCustomAlert("❌ Error al procesar el archivo JSON. Verifique que el archivo no esté corrupto.");
        }
      };
      reader.readAsText(file);
      e.target.value = ""; // Limpiar input
    });
  }

  // Crear Usuario
  const uRole = document.getElementById("user-role");
  const customPermsSection = document.getElementById("custom-perms-section");

  const uPhotoFile = document.getElementById("user-photo-file");
  const uPhotoPreview = document.getElementById("user-photo-preview");
  const btnDeleteUPhoto = document.getElementById("btn-delete-user-photo");

  document.getElementById("btn-import-user-photo").onclick = () => uPhotoFile.click();

  uPhotoFile.onchange = async function(e) {
    const file = e.target.files[0];
    if (file) {
      try {
        userPhotoBase64 = await compressImageToBase64(file);
        uPhotoPreview.innerHTML = `<img src="${userPhotoBase64}" alt="Preview">`;
        btnDeleteUPhoto.classList.remove("hidden");
      } catch (err) {
        console.error("Error al procesar foto del usuario:", err);
        showCustomAlert("❌ Error al procesar la foto del usuario: " + err.message);
      }
    }
  };

  btnDeleteUPhoto.onclick = function() {
    userPhotoBase64 = "";
    uPhotoPreview.innerHTML = `<span class="no-photo-text">Sin Foto</span>`;
    uPhotoFile.value = "";
    btnDeleteUPhoto.classList.add("hidden");
  };

  uRole.onchange = function() {
    if (this.value === "Personalizado") {
      customPermsSection.classList.remove("hidden");
    } else {
      customPermsSection.classList.add("hidden");
    }
  };

  document.getElementById("form-create-user").addEventListener("submit", (e) => {
    e.preventDefault();
    
    const email = document.getElementById("user-email").value.trim().toLowerCase();
    if (!email) {
      showCustomAlert("El correo electrónico es obligatorio.");
      return;
    }
    
    const submitBtn = document.getElementById("btn-save-user");
    submitBtn.disabled = true;

    const username = document.getElementById("user-username").value.trim();
    const name = document.getElementById("user-name").value.trim();
    const role = uRole.value;
    const editEmail = document.getElementById("user-edit-email").value;
    
    let perms = [];
    if (role === "Personalizado") {
      const checkedBoxes = document.querySelectorAll(".custom-module-perm:checked");
      checkedBoxes.forEach(cb => perms.push(cb.value));
    }

    if (editEmail) {
      // Editar
      // Si cambia de email, validar que el nuevo email no esté ocupado por otro usuario
      if (email !== editEmail) {
        const existUser = State.users.find(u => u.email === email);
        if (existUser) {
          showCustomAlert("El nuevo correo electrónico ya se encuentra registrado por otro usuario.");
          submitBtn.disabled = false;
          return;
        }
      }
      
      const user = State.users.find(u => u.email === editEmail);
      if (user) {
        const isActiveUserBeingEdited = State.activeUser && State.activeUser.email.toLowerCase() === editEmail.toLowerCase();
        
        user.email = email;
        user.username = username;
        user.name = name;
        user.role = role;
        user.perms = perms;
        user.photo = userPhotoBase64;

        if (isActiveUserBeingEdited) {
          State.activeUser = user;
        }
        
        showCustomAlert("Usuario actualizado con éxito.");
      }
    } else {
      // Registrar nuevo con contraseña por defecto 2026TyM*
      if (State.users.some(u => u.email === email || (username && u.username && u.username.toLowerCase() === username.toLowerCase()))) {
        showCustomAlert("Ya existe un usuario con este correo electrónico o nombre de usuario.");
        submitBtn.disabled = false;
        return;
      }
      const defaultPassword = "2026TyM*";
      State.users.push({
        email,
        username,
        name,
        password: defaultPassword,
        role,
        perms,
        photo: userPhotoBase64,
        mustChangePassword: true
      });
      
      // Mostrar ventana emergente con Usuario y Contraseña por defecto
      const credUserEl = document.getElementById("new-user-cred-username");
      const credPassEl = document.getElementById("new-user-cred-password");
      const credModal = document.getElementById("modal-new-user-credentials");
      if (credUserEl && credPassEl && credModal) {
        credUserEl.textContent = username || email;
        credPassEl.textContent = defaultPassword;
        credModal.classList.remove("hidden");
        if (window.lucide) lucide.createIcons();
      } else {
        showCustomAlert(`Usuario creado.\nUsuario: ${username || email}\nContraseña: ${defaultPassword}`);
      }
    }

    State.save();
    renderUsersList();
    e.target.reset();
    submitBtn.disabled = false;
    
    // Resetear foto y vista previa
    userPhotoBase64 = "";
    uPhotoPreview.innerHTML = `<span class="no-photo-text">Sin Foto</span>`;
    btnDeleteUPhoto.classList.add("hidden");
    uPhotoFile.value = "";

    // Resetear formulario a su estado de creación
    document.getElementById("user-edit-email").value = "";
    document.getElementById("user-username").value = "";
    document.getElementById("user-form-title").textContent = "Crear Usuario y Permisos";
    document.getElementById("btn-save-user").innerHTML = `<i data-lucide="user-plus"></i> Registrar Usuario`;
    customPermsSection.classList.add("hidden");
    
    // Si editamos el usuario activo y cambió de rol o foto, forzar actualización del layout
    if (editEmail && State.activeUser && State.activeUser.email.toLowerCase() === email.toLowerCase()) {
      applyRolePermissions();
      document.getElementById("user-display-name").textContent = State.activeUser.name;
      document.getElementById("user-display-role").textContent = State.activeUser.role;
      const avatarEl = document.getElementById("user-avatar");
      if (avatarEl) {
        avatarEl.src = hasRenderablePhoto(State.activeUser.photo)
          ? State.activeUser.photo
          : "https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?q=80&w=256&auto=format&fit=crop";
      }
    }
    lucide.createIcons();
  });

  // Switch de Vendedor Meta / Estado
  const sellerStatusToggle = document.getElementById("seller-status-toggle");
  const sellerStatusLabel = document.getElementById("seller-status-label");

  sellerStatusToggle.onchange = function() {
    sellerStatusLabel.textContent = this.checked ? "Activo" : "Inactivo";
  };

  document.getElementById("form-create-seller").addEventListener("submit", (e) => {
    e.preventDefault();
    const name = document.getElementById("seller-name").value.trim();
    const goal = parseInt(document.getElementById("seller-goal").value) || 100;
    const active = sellerStatusToggle.checked;

    if (editingSellerName) {
      if (name !== editingSellerName && State.sellers.some(s => s.name === name)) {
        showCustomAlert("El nuevo nombre ingresado ya pertenece a otro vendedor. No se permiten duplicados.");
        return;
      }
      const existIndex = State.sellers.findIndex(s => s.name === editingSellerName);
      if (existIndex > -1) {
        State.sellers[existIndex] = { name, goal, active };
      }
      editingSellerName = null;
    } else {
      if (State.sellers.some(s => s.name === name)) {
        showCustomAlert("El vendedor ya existe. No se puede crear duplicado.");
        return;
      }
      State.sellers.push({ name, goal, active });
    }

    State.save();
    renderSellersList();
    e.target.reset();
    sellerStatusToggle.checked = true;
    sellerStatusLabel.textContent = "Activo";
    showCustomAlert("Vendedor registrado correctamente.");
  });

  // Switch Global de Modo Oscuro
  const themeToggle = document.getElementById("theme-toggle");
  
  const appFavicon = document.getElementById("app-favicon");
  if (document.body.classList.contains("dark-mode")) {
    if (appFavicon) appFavicon.href = "favicon.png";
  }

  themeToggle.addEventListener("change", function() {
    if (this.checked) {
      document.body.classList.remove("light-mode");
      document.body.classList.add("dark-mode");
      if (appFavicon) appFavicon.href = "favicon.png";
    } else {
      document.body.classList.remove("dark-mode");
      document.body.classList.add("light-mode");
      if (appFavicon) appFavicon.href = "favicon-light.png";
    }
    const prodSelect = document.getElementById("exit-product-select");
    if (prodSelect && prodSelect.value) {
      prodSelect.onchange();
    }
  });

  // Modal handlers
  document.getElementById("btn-close-modal").onclick = function() {
    document.getElementById("modal-container").classList.add("hidden");
  };
}

// RENDER: Productos Registrados
function renderProductsList(searchQuery = "") {
  const tbody = document.querySelector("#table-products-list tbody");
  tbody.innerHTML = "";

  const q = searchQuery.toLowerCase();
  const filtered = State.products
    .filter(p =>
      String(p.name || "").toLowerCase().includes(q) ||
      String(p.sku || "").toLowerCase().includes(q) ||
      String(p.barcode || "").toLowerCase().includes(q)
    )
    .sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));

  const frag = document.createDocumentFragment();
  filtered.forEach(p => {
    const tr = document.createElement("tr");
    const cbm = calculateProductCBM(p.height, p.width, p.length, p.boxQty);
    const weightVal = parseFloat(p.weight) || 0;
    const photoImg = hasRenderablePhoto(p.photo) ? `<img src="${p.photo}" loading="lazy" decoding="async" class="table-img-thumb" style="width: 40px; height: 40px; object-fit: cover; border-radius: 4px;">` : `<span class="text-muted font-sm">Sin Foto</span>`;

    tr.innerHTML = `
      <td>${photoImg}</td>
      <td>
        <span class="text-bold">${p.sku}</span><br>
        <span class="text-muted font-sm">${p.barcode}</span>
      </td>
      <td>
        <span>${p.name}</span><br>
        <span class="badge badge-teal">${p.category}</span>
      </td>
      <td>
        <span>${cbm.toFixed(6)} m³</span><br>
        <span class="text-muted font-sm">${p.boxQty} uds/caja | ${weightVal.toFixed(2)} Kg</span>
      </td>
      <td>
        <button class="btn btn-secondary btn-sm btn-edit-p" data-sku="${p.sku}" title="Editar Producto"><i data-lucide="edit-2"></i></button>
        <button class="btn btn-danger btn-sm btn-del-p" data-sku="${p.sku}" title="Eliminar Producto"><i data-lucide="trash"></i></button>
      </td>
    `;
    frag.appendChild(tr);
  });
  tbody.appendChild(frag);

  // Listeners de edición/eliminación
  document.querySelectorAll(".btn-edit-p").forEach(btn => {
    btn.onclick = async function() {
      const sku = this.getAttribute("data-sku");
      const p = State.products.find(prod => prod.sku === sku);
      if (p) {
        if (p.photo === "__LAZY_IMAGE__" && p.sku) {
          try {
            const r = await fetch(`/api/products/${encodeURIComponent(p.sku)}`);
            if (r.ok) {
              const fullProd = await r.json();
              if (fullProd && typeof fullProd.photo === "string") {
                p.photo = fullProd.photo;
              }
            }
          } catch (e) {}
        }
        editingProductSku = p.sku; // Registrar que estamos editando
        productPhotoBase64 = hasRenderablePhoto(p.photo) ? p.photo : (p.photo === "__LAZY_IMAGE__" ? "__LAZY_IMAGE__" : "");
        document.getElementById("prod-sku").value = p.sku;
        document.getElementById("prod-barcode").value = p.barcode;
        document.getElementById("prod-name").value = p.name;
        document.getElementById("prod-category").value = p.category;
        document.getElementById("prod-height").value = p.height;
        document.getElementById("prod-width").value = p.width;
        document.getElementById("prod-length").value = p.length;
        document.getElementById("prod-box-qty").value = p.boxQty;
        const weightInput = document.getElementById("prod-weight");
        if (weightInput) weightInput.value = p.weight !== undefined ? p.weight : "";
        if (hasRenderablePhoto(p.photo)) {
          document.getElementById("prod-photo-preview").innerHTML = `<img src="${p.photo}" alt="Photo">`;
          document.getElementById("btn-delete-photo").classList.remove("hidden");
        } else {
          document.getElementById("prod-photo-preview").innerHTML = `<span class="no-photo-text">Sin Foto</span>`;
          document.getElementById("btn-delete-photo").classList.add("hidden");
        }
        const titleEl = document.getElementById("prod-form-title");
        if (titleEl) titleEl.textContent = `Editar Producto: ${p.sku}`;
        const saveBtn = document.getElementById("btn-save-product");
        if (saveBtn) saveBtn.innerHTML = `<i data-lucide="save"></i> Actualizar Producto`;
        const cancelBtn = document.getElementById("btn-cancel-edit-product");
        if (cancelBtn) cancelBtn.classList.remove("hidden");
        const prodCbmEl = document.getElementById("prod-cbm-display");
        if (prodCbmEl) {
          const cbmVal = calculateProductCBM(parseFloat(p.height) || 0, parseFloat(p.width) || 0, parseFloat(p.length) || 0, parseInt(p.boxQty, 10) || 1);
          prodCbmEl.value = `${cbmVal.toFixed(6)} m³`;
        }
        document.querySelector(".tab-btn[data-tab='tab-productos']")?.click();
        document.getElementById("form-create-product")?.scrollIntoView({ behavior: "smooth", block: "start" });
        refreshIconsIn(document.getElementById("form-create-product"));
      }
    };
  });

  document.querySelectorAll(".btn-del-p").forEach(btn => {
    btn.onclick = async function() {
      const sku = this.getAttribute("data-sku");
      if (await showCustomConfirm(`¿Está seguro de eliminar el producto con SKU: ${sku}?`)) {
        State.products = State.products.filter(p => p.sku !== sku);
        if (editingProductSku === sku) {
          editingProductSku = null;
          document.getElementById("btn-cancel-edit-product")?.click();
        }
        invalidateInventoryCache();
        State.save(['products']);
        updateSummaryWidget();
        renderProductsList(document.getElementById("search-products-list")?.value.trim() || "");
      }
    };
  });
  refreshIconsIn(tbody);
}

// RENDER: Bodegas Registradas
function renderWarehouseList() {
  const ul = document.getElementById("list-warehouses");
  ul.innerHTML = "";
  State.warehouses.forEach(wh => {
    const li = document.createElement("li");
    li.className = "list-group-item";
    li.innerHTML = `
      <span><i data-lucide="map-pin" class="text-teal mr-2"></i> ${wh}</span>
      <div class="btn-group-row" style="display: flex; gap: 8px;">
        <button class="btn btn-secondary btn-sm btn-edit-wh" data-name="${wh}"><i data-lucide="edit-2"></i></button>
        <button class="btn btn-danger btn-sm btn-del-wh" data-name="${wh}"><i data-lucide="trash"></i></button>
      </div>
    `;
    ul.appendChild(li);
  });

  document.querySelectorAll(".btn-del-wh").forEach(btn => {
    btn.onclick = async function() {
      const name = this.getAttribute("data-name");
      
      // Validar si la bodega tiene stock activo de algún producto
      const stockData = getInventoryStock();
      let hasActiveStock = false;
      for (const sku in stockData) {
        if (stockData[sku][name] && stockData[sku][name] > 0) {
          hasActiveStock = true;
          break;
        }
      }
      
      if (hasActiveStock) {
        showCustomAlert(`❌ No se puede eliminar la bodega "${name}" porque contiene productos con stock activo. Traslade los productos a otra bodega antes de proceder.`);
        return;
      }

      if (await showCustomConfirm(`¿Eliminar bodega "${name}"? Esto afectará el stock reportado en ella.`)) {
        State.warehouses = State.warehouses.filter(w => w !== name);
        State.save();
        updateSummaryWidget();
        renderWarehouseList();
      }
    };
  });

  document.querySelectorAll(".btn-edit-wh").forEach(btn => {
    btn.onclick = async function() {
      const oldName = this.getAttribute("data-name");
      const newName = prompt(`Editar nombre para la bodega "${oldName}":`, oldName);
      if (newName && newName.trim() !== "" && newName !== oldName) {
        const cleanNewName = newName.trim().toUpperCase();
        if (State.warehouses.includes(cleanNewName)) {
          showCustomAlert("Esa bodega ya existe.");
          return;
        }

        // Update in warehouses array
        const idx = State.warehouses.indexOf(oldName);
        if (idx !== -1) State.warehouses[idx] = cleanNewName;

        // Update past records
        State.ingresos.forEach(doc => { if (doc.warehouse === oldName) doc.warehouse = cleanNewName; });
        State.salidas.forEach(doc => {
          if (doc.warehouse === oldName) doc.warehouse = cleanNewName;
          if (Array.isArray(doc.items)) {
            doc.items.forEach(it => { if (it && it.warehouse === oldName) it.warehouse = cleanNewName; });
          }
        });
        State.traslados.forEach(doc => {
          if (doc.originWarehouse === oldName) doc.originWarehouse = cleanNewName;
          if (doc.destWarehouse === oldName) doc.destWarehouse = cleanNewName;
        });

        State.save();
        showCustomAlert(`✅ Bodega renombrada a "${cleanNewName}". Las transacciones asociadas han sido actualizadas.`);
        updateSummaryWidget();
        renderWarehouseList();
      }
    };
  });
  lucide.createIcons();
}

// RENDER: Puntos de Venta
function renderPveList() {
  const ul = document.getElementById("list-pve");
  ul.innerHTML = "";
  State.pve.forEach(name => {
    const li = document.createElement("li");
    li.className = "list-group-item";
    li.innerHTML = `
      <span><i data-lucide="store" class="text-teal mr-2"></i> ${name}</span>
      <div>
        <button class="btn btn-secondary btn-sm btn-edit-pve" data-name="${name}"><i data-lucide="edit-2"></i></button>
        <button class="btn btn-danger btn-sm btn-del-pve" data-name="${name}"><i data-lucide="trash"></i></button>
      </div>
    `;
    ul.appendChild(li);
  });

  document.querySelectorAll(".btn-edit-pve").forEach(btn => {
    btn.onclick = async function() {
      const name = this.getAttribute("data-name");
      document.getElementById("pve-edit-name").value = name;
      document.getElementById("pve-name").value = name;
      document.getElementById("pve-form-title").textContent = "Editar Punto de Venta";
      document.getElementById("btn-save-pve").innerHTML = `<i data-lucide="save"></i> Actualizar`;
      lucide.createIcons();
      document.getElementById("pve-form-title").scrollIntoView({ behavior: "smooth" });
    };
  });

  document.querySelectorAll(".btn-del-pve").forEach(btn => {
    btn.onclick = async function() {
      const name = this.getAttribute("data-name");
      if (await showCustomConfirm(`¿Eliminar punto de venta "${name}"?`)) {
        State.pve = State.pve.filter(item => item !== name);
        State.save();
        renderPveList();
        updateExitPveOptions();
        initDashboardFilters();
        initDocsPveFilter();
      }
    };
  });
  lucide.createIcons();
}

// RENDER: Transportadoras
function renderCarriersList() {
  const ul = document.getElementById("list-carriers");
  ul.innerHTML = "";

  // Agregadas dinámicas
  State.carriers.forEach(c => {
    const li = document.createElement("li");
    li.className = "list-group-item";
    li.innerHTML = `
      <span><i data-lucide="truck"></i> ${c}</span>
      <div>
        <button class="btn btn-secondary btn-sm btn-edit-car" data-name="${c}"><i data-lucide="edit-2"></i></button>
        <button class="btn btn-danger btn-sm btn-del-car" data-name="${c}"><i data-lucide="trash"></i></button>
      </div>
    `;
    ul.appendChild(li);
  });

  document.querySelectorAll(".btn-edit-car").forEach(btn => {
    btn.onclick = async function() {
      const name = this.getAttribute("data-name");
      const c = State.carriers.find(carrier => carrier === name);
      if (c) {
        document.getElementById("carrier-edit-name").value = c;
        document.getElementById("carrier-name").value = c;
        document.getElementById("carrier-form-title").textContent = "Editar Transportadora";
        document.getElementById("btn-save-carrier").innerHTML = `<i data-lucide="save"></i> Actualizar`;
        lucide.createIcons();
      }
    };
  });

  document.querySelectorAll(".btn-del-car").forEach(btn => {
    btn.onclick = async function() {
      const name = this.getAttribute("data-name");
      if (await showCustomConfirm(`¿Eliminar transportadora "${name}"?`)) {
        State.carriers = State.carriers.filter(c => c !== name);
        State.save();
        renderCarriersList();
      }
    };
  });
  lucide.createIcons();
}

// RENDER: Usuarios
function renderUsersList() {
  const tbody = document.querySelector("#table-users-list tbody");
  tbody.innerHTML = "";
  State.users.forEach(u => {
    const tr = document.createElement("tr");
    const photoImg = hasRenderablePhoto(u.photo) ? `<img src="${u.photo}" class="table-img-thumb" style="width: 40px; height: 40px; object-fit: cover; border-radius: 50%;">` : `<span class="text-muted font-sm">Sin Foto</span>`;
    tr.innerHTML = `
      <td>${photoImg}</td>
      <td>${u.username || '-'}</td>
      <td>${u.name}</td>
      <td>${u.email}</td>
      <td><span class="badge badge-teal">${u.role}</span></td>
      <td>
        <button class="btn btn-secondary btn-sm btn-edit-user" data-email="${u.email}"><i data-lucide="edit-2"></i></button>
        <button class="btn btn-danger btn-sm btn-del-user" data-email="${u.email}" ${u.email === DEFAULT_USER.email ? 'disabled' : ''}><i data-lucide="trash"></i></button>
      </td>
    `;
    tbody.appendChild(tr);
  });

  document.querySelectorAll(".btn-edit-user").forEach(btn => {
    btn.onclick = async function() {
      const email = this.getAttribute("data-email");
      const u = State.users.find(user => user.email === email);
      if (u) {
        if (u.photo === "__LAZY_IMAGE__" && u.email) {
          try {
            const r = await fetch(`/api/users/${encodeURIComponent(u.email)}`);
            if (r.ok) {
              const fullUser = await r.json();
              if (fullUser && typeof fullUser.photo === "string") {
                u.photo = fullUser.photo;
              }
            }
          } catch (e) {}
        }
        document.getElementById("user-edit-email").value = u.email;
        document.getElementById("user-email").value = u.email;
        document.getElementById("user-username").value = u.username || "";
        document.getElementById("user-name").value = u.name;
        
        const roleSelect = document.getElementById("user-role");
        roleSelect.value = u.role;
        
        userPhotoBase64 = hasRenderablePhoto(u.photo) ? u.photo : (u.photo === "__LAZY_IMAGE__" ? "__LAZY_IMAGE__" : "");
        const uPhotoPreview = document.getElementById("user-photo-preview");
        const btnDeleteUPhoto = document.getElementById("btn-delete-user-photo");
        if (hasRenderablePhoto(userPhotoBase64)) {
          uPhotoPreview.innerHTML = `<img src="${userPhotoBase64}" alt="Photo">`;
          btnDeleteUPhoto.classList.remove("hidden");
        } else {
          uPhotoPreview.innerHTML = `<span class="no-photo-text">Sin Foto</span>`;
          btnDeleteUPhoto.classList.add("hidden");
        }

        const customPermsSection = document.getElementById("custom-perms-section");
        if (u.role === "Personalizado") {
          customPermsSection.classList.remove("hidden");
          // Desmarcar todos primero
          document.querySelectorAll(".custom-module-perm").forEach(cb => cb.checked = false);
          // Marcar los correspondientes
          if (u.perms) {
            u.perms.forEach(perm => {
              const cb = document.querySelector(`.custom-module-perm[value="${perm}"]`);
              if (cb) cb.checked = true;
            });
          }
        } else {
          customPermsSection.classList.add("hidden");
        }
        
        document.getElementById("user-form-title").textContent = "Editar Usuario y Permisos";
        document.getElementById("btn-save-user").innerHTML = `<i data-lucide="save"></i> Actualizar Usuario`;
        lucide.createIcons();
        
        // Hacer scroll suave al inicio del formulario
        document.getElementById("user-form-title").scrollIntoView({ behavior: "smooth" });
      }
    };
  });

  document.querySelectorAll(".btn-del-user").forEach(btn => {
    btn.onclick = async function() {
      const email = this.getAttribute("data-email");
      if (await showCustomConfirm(`¿Está seguro de eliminar al usuario ${email}?`)) {
        State.users = State.users.filter(u => u.email !== email);
        if (State.activeUser && State.activeUser.email.toLowerCase() === email.toLowerCase()) {
          document.getElementById("logout-btn").click();
          return;
        }
        State.save();
        renderUsersList();
      }
    };
  });
  lucide.createIcons();
}

// RENDER: Vendedores
function renderSellersList() {
  const tbody = document.querySelector("#table-sellers-list tbody");
  tbody.innerHTML = "";
  State.sellers.forEach(s => {
    const tr = document.createElement("tr");
    const statusText = s.active ? "Activo" : "Inactivo";
    const statusClass = s.active ? "badge-success" : "badge-danger";
    tr.innerHTML = `
      <td>${s.name}</td>
      <td>${s.goal} uds</td>
      <td><span class="badge ${statusClass}">${statusText}</span></td>
      <td>
        <button class="btn btn-secondary btn-sm btn-edit-sel" data-name="${s.name}"><i data-lucide="edit-2"></i></button>
        <button class="btn btn-secondary btn-sm btn-toggle-sel" data-name="${s.name}"><i data-lucide="refresh-cw"></i> Cambiar Estado</button>
        <button class="btn btn-danger btn-sm btn-del-sel" data-name="${s.name}"><i data-lucide="trash"></i></button>
      </td>
    `;
    tbody.appendChild(tr);
  });

  document.querySelectorAll(".btn-toggle-sel").forEach(btn => {
    btn.onclick = async function() {
      const name = this.getAttribute("data-name");
      const sel = State.sellers.find(s => s.name === name);
      if (sel) {
        sel.active = !sel.active;
        State.save();
        renderSellersList();
      }
    };
  });

  document.querySelectorAll(".btn-edit-sel").forEach(btn => {
    btn.onclick = async function() {
      const name = this.getAttribute("data-name");
      const sel = State.sellers.find(s => s.name === name);
      if (sel) {
        editingSellerName = sel.name;
        document.getElementById("seller-name").value = sel.name;
        document.getElementById("seller-goal").value = sel.goal;
        const toggle = document.getElementById("seller-status-toggle");
        toggle.checked = sel.active;
        document.getElementById("seller-status-label").textContent = sel.active ? "Activo" : "Inactivo";
      }
    };
  });

  document.querySelectorAll(".btn-del-sel").forEach(btn => {
    btn.onclick = async function() {
      const name = this.getAttribute("data-name");
      if (await showCustomConfirm(`¿Eliminar al vendedor(a) ${name}?`)) {
        State.sellers = State.sellers.filter(s => s.name !== name);
        State.save();
        renderSellersList();
      }
    };
  });
  lucide.createIcons();
}


// ==========================================================================
// MÓDULO INGRESO MERCANCÍA (TRANSACCIONAL)
// ==========================================================================
let currentEntryItems = []; // [{sku, name, category, qty}]

function resetStockEntryForm() {
  currentEntryItems = [];
  document.getElementById("form-stock-entry").reset();
  
  // Rellenar fecha de hoy (calendario local)
  const today = getLocalTodayYMD();
  document.getElementById("entry-date").value = today;

  // Cargar select de Bodegas
  const whSelect = document.getElementById("entry-warehouse");
  whSelect.innerHTML = State.warehouses.map(w => `<option value="${w}">${w}</option>`).join("");



  // Cargar select de productos
  const prodSelect = document.getElementById("entry-product-select");
  const sortedProdsE = [...State.products].sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  prodSelect.innerHTML = `<option value="">Seleccione un producto...</option>` + 
    sortedProdsE.map(p => `<option value="${p.sku}">${p.name}</option>`).join("");

  // Limpiar campos automáticos
  document.getElementById("entry-auto-sku").value = "";
  document.getElementById("entry-auto-barcode").value = "";
  document.getElementById("entry-auto-category").value = "";

  renderEntryItemsTable();
}

// Autocompletado del producto al seleccionarlo
document.getElementById("entry-product-select").onchange = function() {
  const sku = this.value;
  const p = State.products.find(prod => prod.sku === sku);
  if (p) {
    document.getElementById("entry-auto-sku").value = p.sku;
    document.getElementById("entry-auto-barcode").value = p.barcode;
    document.getElementById("entry-auto-category").value = p.category;
  } else {
    document.getElementById("entry-auto-sku").value = "";
    document.getElementById("entry-auto-barcode").value = "";
    document.getElementById("entry-auto-category").value = "";
  }
};

// Botón añadir multilínea
document.getElementById("btn-add-entry-item").onclick = function() {
  const sku = document.getElementById("entry-product-select").value;
  const qty = parseInt(document.getElementById("entry-product-qty").value) || 0;

  if (!sku) {
    showCustomAlert("Por favor seleccione un producto.");
    return;
  }
  if (qty <= 0) {
    showCustomAlert("Ingrese una cantidad válida mayor a 0.");
    return;
  }

  const p = State.products.find(prod => prod.sku === sku);
  if (p) {
    // Si ya existe en la lista temporal, sumamos cantidad
    if (p.category === "ME") {
      openAssignSerialsModal(p, qty, function(serials) {
        addEntryItemWithSerials(p, qty, serials);
      });
    } else {
      addEntryItemWithSerials(p, qty, null);
    }
  }
};

function addEntryItemWithSerials(p, qty, serials) {
  const exist = currentEntryItems.find(item => item.sku === p.sku);
  if (exist) {
    exist.qty += qty;
    if (serials) exist.serials = (exist.serials || []).concat(serials);
  } else {
    currentEntryItems.push({ sku: p.sku, name: p.name, category: p.category, qty: qty, serials: serials || [] });
  }
  
  // Limpiar select de productos y cantidad en fila
  document.getElementById("entry-product-select").value = "";
  document.getElementById("entry-product-qty").value = "";
  document.getElementById("entry-auto-sku").value = "";
  document.getElementById("entry-auto-barcode").value = "";
  document.getElementById("entry-auto-category").value = "";

  renderEntryItemsTable();
}

function renderEntryItemsTable() {
  const tbody = document.querySelector("#table-entry-items tbody");
  tbody.innerHTML = "";

  currentEntryItems.forEach((item, index) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${item.name}</td>
      <td><span class="text-bold">${item.sku}</span></td>
      <td><span class="badge badge-teal">${item.category}</span></td>
      <td>${item.qty} uds</td>
      <td>
        <button type="button" class="btn btn-danger btn-sm btn-del-entry-item" data-index="${index}"><i data-lucide="trash"></i></button>
      </td>
    `;
    tbody.appendChild(tr);
  });

  document.querySelectorAll(".btn-del-entry-item").forEach(btn => {
    btn.onclick = async function() {
      const idx = parseInt(this.getAttribute("data-index"));
      currentEntryItems.splice(idx, 1);
      renderEntryItemsTable();
    };
  });
  lucide.createIcons();
}

// Submit Procesar Ingreso
document.getElementById("form-stock-entry").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (currentEntryItems.length === 0) {
    showCustomAlert("Debe agregar al menos un producto a la lista de ingresos.");
    return;
  }

  const date = document.getElementById("entry-date").value;
  const warehouse = String(document.getElementById("entry-warehouse").value || "").trim();
  const condition = document.getElementById("entry-condition").value;
  const notes = document.getElementById("entry-notes").value.trim();

  // Generar Folio
  const folioNum = getNextFolio(State.ingresos);
  const id = `ING-${folioNum}`;

  const newDoc = {
    id,
    date,
    warehouse,
    condition,
    notes,
    createdAt: new Date().toISOString(),
    items: currentEntryItems.map(it => ({
      ...it,
      sku: String(it.sku || "").trim(),
      serials: Array.isArray(it.serials) ? it.serials.map(s => String(s || "").trim()).filter(Boolean) : []
    }))
  };

  _activeTransactionalWrites++;
  try {
    const res = await fetch(`/api/ingresos/${encodeURIComponent(id)}`, {
      method: "PUT",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(newDoc)
    });
    const resData = await res.json().catch(() => ({}));
    if (!res.ok) {
      showCustomAlert(resData.error || "No fue posible guardar el documento de ingreso en el servidor.", "error");
      return;
    }
    upsertStateRecord("ingresos", resData.document || newDoc, "id");
    updateSummaryWidget();
    resetStockEntryForm();
    showCustomAlert(`Documento de Ingreso ${id} procesado con éxito.`);
  } catch (err) {
    console.error("Error guardando ingreso:", err);
    showCustomAlert("Error de conexión al guardar el documento de ingreso.", "error");
  } finally {
    _activeTransactionalWrites = Math.max(0, _activeTransactionalWrites - 1);
  }
});




// ==========================================================================
// MÓDULO SALIDA MERCANCÍA (TRANSACCIONAL)
// ==========================================================================
let currentExitItems = []; // [{sku, name, category, qty, price, warehouse}]

// --- Helpers de formato de precio con separador de miles ---
function formatPriceDisplay(val) {
  // Convierte 45000 -> "45.000" (puntos como separador de miles, sin decimales)
  if (!val && val !== 0) return "";
  return Math.round(val).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
}

function parsePriceInput(str) {
  // Convierte "45.000" o "45000" -> 45000 (número)
  if (typeof str !== "string") str = String(str);
  return parseFloat(str.replace(/\./g, "").replace(/,/g, ".")) || 0;
}

function attachPriceInputFormat(el) {
  // Formatea mientras el usuario escribe: solo deja dígitos y pone separadores
  el.addEventListener("input", function() {
    const raw = this.value.replace(/[^0-9]/g, ""); // solo dígitos
    const num = parseInt(raw, 10);
    if (raw === "") { this.value = ""; return; }
    this.value = isNaN(num) ? "" : num.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  });
  el.addEventListener("keydown", function(e) {
    // Permitir: backspace, delete, flechas, tab, ctrl+a/c/v/x
    const allowed = ["Backspace","Delete","ArrowLeft","ArrowRight","Tab","Home","End"];
    if (allowed.includes(e.key)) return;
    if ((e.ctrlKey || e.metaKey) && ["a","c","v","x"].includes(e.key.toLowerCase())) return;
    if (!/^[0-9]$/.test(e.key)) e.preventDefault();
  });
}

function attachIdCardInputFormat(el) {
  // Formatea mientras el usuario escribe: solo deja dígitos y pone separadores de miles con puntos
  el.addEventListener("input", function() {
    const raw = this.value.replace(/[^0-9]/g, ""); // solo dígitos
    const num = parseInt(raw, 10);
    if (raw === "") { this.value = ""; return; }
    this.value = isNaN(num) ? "" : num.toString().replace(/\B(?=(\d{3})+(?!\d))/g, ".");
  });
  el.addEventListener("keydown", function(e) {
    const allowed = ["Backspace","Delete","ArrowLeft","ArrowRight","Tab","Home","End"];
    if (allowed.includes(e.key)) return;
    if ((e.ctrlKey || e.metaKey) && ["a","c","v","x"].includes(e.key.toLowerCase())) return;
    if (!/^[0-9]$/.test(e.key)) e.preventDefault();
  });
}

function attachPhoneInputFormat(el) {
  // Limita el teléfono a solo dígitos y máximo 10 caracteres
  el.addEventListener("input", function() {
    this.value = this.value.replace(/[^0-9]/g, "").slice(0, 12);
  });
  el.addEventListener("keydown", function(e) {
    const allowed = ["Backspace","Delete","ArrowLeft","ArrowRight","Tab","Home","End"];
    if (allowed.includes(e.key)) return;
    if ((e.ctrlKey || e.metaKey) && ["a","c","v","x"].includes(e.key.toLowerCase())) return;
    if (!/^[0-9]$/.test(e.key)) e.preventDefault();
  });
}

function showCustomAlert(msg) {
  const modal = document.getElementById("modal-custom-alert");
  if (!modal) return showCustomAlert(msg); // fallback
  document.getElementById("modal-custom-alert-msg").textContent = msg;
  modal.classList.remove("hidden");
}

function compressImageToBase64(file, maxWidth = 1000, maxHeight = 1000, quality = 0.82) {
  return new Promise((resolve, reject) => {
    if (!file.type.startsWith("image/")) {
      reject(new Error("El archivo no es una imagen válida"));
      return;
    }
    const reader = new FileReader();
    reader.readAsDataURL(file);
    reader.onload = (event) => {
      // Filtro de seguridad: si la imagen pesa menos de 200 KB, omitir compresión
      if (file.size < 200 * 1024) {
        resolve(event.target.result);
        return;
      }
      
      const img = new Image();
      img.src = event.target.result;
      img.onload = () => {
        let width = img.width;
        let height = img.height;

        if (width > maxWidth || height > maxHeight) {
          if (width > height) {
            height = Math.round((height * maxWidth) / width);
            width = maxWidth;
          } else {
            width = Math.round((width * maxHeight) / height);
            height = maxHeight;
          }
        }

        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, width, height);
        
        // Export as compressed jpeg (removes EXIF metadata automatically)
        const dataUrl = canvas.toDataURL("image/jpeg", quality);
        resolve(dataUrl);
      };
      img.onerror = (err) => reject(err);
    };
    reader.onerror = (err) => reject(err);
  });
}

function isCarrierGuidePdfFile(file) {
  if (!file) return false;
  const mime = (file.type || "").toLowerCase();
  const name = (file.name || "").toLowerCase();
  return mime === "application/pdf" || name.endsWith(".pdf");
}

function isCarrierGuideImageFile(file) {
  if (!file) return false;
  const mime = (file.type || "").toLowerCase();
  const name = (file.name || "").toLowerCase();
  return mime.startsWith("image/") || /\.(jpe?g|png|gif|webp|bmp|svg|heic|heif)$/i.test(name);
}

function formatCarrierGuideFileSize(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 KB";
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

function readCarrierGuideFileAsDataURL(file) {
  if (isCarrierGuidePdfFile(file)) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = (event) => {
        const raw = String((event && event.target && event.target.result) || "");
        const commaIdx = raw.indexOf(",");
        const b64 = (commaIdx >= 0 ? raw.slice(commaIdx + 1) : raw).trim();
        if (!b64) {
          reject(new Error("El archivo PDF está vacío o no pudo leerse."));
          return;
        }
        try {
          const headSample = atob(b64.slice(0, 120));
          if (!headSample.includes("%PDF-")) {
            reject(new Error("El archivo seleccionado no corresponde a un documento PDF válido."));
            return;
          }
        } catch (err) {
          reject(new Error("Error al decodificar el archivo PDF de soporte."));
          return;
        }
        resolve(`data:application/pdf;base64,${b64}`);
      };
      reader.onerror = () => reject(new Error("Error al leer el archivo PDF de soporte."));
      reader.readAsDataURL(file);
    });
  }
  if (isCarrierGuideImageFile(file)) {
    return compressImageToBase64(file);
  }
  return Promise.reject(new Error("Formato de archivo no permitido. Adjunte una imagen o un archivo PDF."));
}

function isCarrierGuidePdfDataUrl(dataUrl, fileName = "") {
  if (!dataUrl || typeof dataUrl !== "string" || dataUrl === "__LAZY_IMAGE__") return false;
  if (dataUrl.startsWith("data:application/pdf")) return true;
  if (String(fileName || "").toLowerCase().endsWith(".pdf")) return true;
  const commaIdx = dataUrl.indexOf(",");
  const b64Sample = (commaIdx >= 0 ? dataUrl.slice(commaIdx + 1, commaIdx + 24) : dataUrl.slice(0, 24)).trim();
  return b64Sample.startsWith("JVBERi");
}

function carrierGuideDataUrlToBlob(dataUrl, fallbackMime = "application/octet-stream") {
  const raw = String(dataUrl || "");
  const commaIdx = raw.indexOf(",");
  let mime = fallbackMime;
  let b64 = raw;
  if (commaIdx >= 0) {
    const meta = raw.slice(0, commaIdx);
    b64 = raw.slice(commaIdx + 1);
    const match = meta.match(/^data:([^;]+)/i);
    if (match && match[1]) mime = match[1];
  }
  const binary = atob(b64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return { blob: new Blob([bytes], { type: mime }), mime, bytes };
}

function openCarrierGuideInNewTab(dataUrl, isPdf = false) {
  try {
    const { blob } = carrierGuideDataUrlToBlob(dataUrl, isPdf ? "application/pdf" : "image/jpeg");
    const blobUrl = URL.createObjectURL(blob);
    window.open(blobUrl, "_blank", "noopener");
    setTimeout(() => URL.revokeObjectURL(blobUrl), 120000);
  } catch (err) {
    console.error("Error abriendo soporte de guía:", err);
    showCustomAlert("No fue posible abrir el archivo de soporte en una nueva pestaña.");
  }
}

function downloadCarrierGuideSupport(dataUrl, fileName, isPdf = false) {
  try {
    const { blob } = carrierGuideDataUrlToBlob(dataUrl, isPdf ? "application/pdf" : "image/jpeg");
    const blobUrl = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = blobUrl;
    a.download = fileName || (isPdf ? "guia_transporte.pdf" : "guia_transporte.jpg");
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 15000);
  } catch (err) {
    console.error("Error descargando soporte de guía:", err);
    showCustomAlert("No fue posible descargar el archivo de soporte.");
  }
}

function updateCarrierGuideFileInfoUI() {
  const fileInput = document.getElementById("exit-carrier-guide-image");
  const infoBox = document.getElementById("exit-carrier-guide-file-info");
  if (!infoBox) return;

  const clearInfoBox = () => {
    infoBox.innerHTML = "";
    infoBox.style.display = "none";
    infoBox.classList.add("hidden");
  };

  const file = fileInput && fileInput.files && fileInput.files[0];
  if (!file) {
    clearInfoBox();
    return;
  }

  if (file.size > 10 * 1024 * 1024) {
    showCustomAlert("El archivo de soporte de la guía transportadora no puede superar los 10 MB.");
    fileInput.value = "";
    clearInfoBox();
    return;
  }

  const isPdf = isCarrierGuidePdfFile(file);
  const isImg = isCarrierGuideImageFile(file);
  if (!isPdf && !isImg) {
    showCustomAlert("Formato no permitido. Adjunte una imagen o un archivo PDF como soporte de envío.");
    fileInput.value = "";
    clearInfoBox();
    return;
  }

  const badgeBg = isPdf ? "#dc2626" : "var(--primary)";
  const badgeText = isPdf ? "PDF" : "IMAGEN";
  infoBox.innerHTML = `
    <div style="display: flex; align-items: center; gap: 8px; min-width: 0; overflow: hidden;">
      <span style="background: ${badgeBg}; color: #fff; font-weight: 700; font-size: 10px; padding: 2px 6px; border-radius: 4px; flex-shrink: 0;">${badgeText}</span>
      <span style="white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--text-main); font-weight: 500;" title="${escapeHtmlAttrValue(file.name)}">${escapeHtmlAttrValue(file.name)}</span>
      <span style="color: var(--text-muted); flex-shrink: 0;">(${formatCarrierGuideFileSize(file.size)})</span>
    </div>
    <button type="button" id="btn-remove-carrier-guide-file" class="btn btn-secondary btn-sm" style="padding: 2px 8px; font-size: 11px; flex-shrink: 0;">Quitar</button>
  `;
  infoBox.classList.remove("hidden");
  infoBox.style.display = "flex";
  const removeBtn = document.getElementById("btn-remove-carrier-guide-file");
  if (removeBtn) {
    removeBtn.onclick = function() {
      fileInput.value = "";
      clearInfoBox();
    };
  }
}

function populateSalidaCarrierGuideContainer(container, doc) {
  if (!container || !doc || !doc.carrierGuide || doc.carrierGuide === "__LAZY_IMAGE__") return;

  const isPdf = isCarrierGuidePdfDataUrl(doc.carrierGuide, doc.carrierGuideName);
  const ext = isPdf ? "pdf" : "jpg";
  const fileName = doc.carrierGuideName || `Guia_${doc.id}.${ext}`;

  if (isPdf) {
    container.innerHTML = `
      <div style="font-weight: bold; margin-bottom: 8px; text-align: left;" class="label">Guía Transportadora (Soporte PDF):</div>
      <div style="display: flex; flex-direction: column; align-items: center; gap: 10px; padding: 12px; border: 1px solid var(--border-color); border-radius: var(--radius-sm); background: var(--bg-secondary);">
        <div id="carrier-guide-pdf-preview-wrap" title="Clic para abrir el PDF en tamaño completo" style="cursor: pointer; width: 100%; display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px;">
          <div style="display: inline-flex; align-items: center; gap: 8px; padding: 8px 12px; border-radius: var(--radius-sm); border: 1px dashed var(--border-color);">
            <span style="background: #dc2626; color: #fff; font-weight: 700; font-size: 11px; padding: 2px 7px; border-radius: 4px;">PDF</span>
            <span style="font-size: 13px; font-weight: 600; color: var(--text-main); word-break: break-all;">${escapeHtmlAttrValue(fileName)}</span>
          </div>
          <canvas id="carrier-guide-pdf-canvas" class="hidden" style="max-width: 100%; max-height: 280px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: #ffffff; object-fit: contain;"></canvas>
          <span id="carrier-guide-pdf-meta" class="text-muted font-sm">Clic para visualizar el documento completo</span>
        </div>
        <div style="display: flex; flex-wrap: wrap; justify-content: center; gap: 8px;">
          <button type="button" class="btn btn-primary btn-sm btn-open-carrier-guide" style="display: inline-flex; align-items: center; gap: 6px;">
            <i data-lucide="external-link" style="width: 14px; height: 14px;"></i> Ver PDF
          </button>
          <button type="button" class="btn btn-secondary btn-sm btn-download-carrier-guide" style="display: inline-flex; align-items: center; gap: 6px;">
            <i data-lucide="download" style="width: 14px; height: 14px;"></i> Descargar PDF
          </button>
        </div>
      </div>
    `;

    const previewWrap = container.querySelector("#carrier-guide-pdf-preview-wrap");
    if (previewWrap) previewWrap.onclick = () => openCarrierGuideInNewTab(doc.carrierGuide, true);
    const openBtn = container.querySelector(".btn-open-carrier-guide");
    if (openBtn) openBtn.onclick = () => openCarrierGuideInNewTab(doc.carrierGuide, true);
    const dlBtn = container.querySelector(".btn-download-carrier-guide");
    if (dlBtn) dlBtn.onclick = () => downloadCarrierGuideSupport(doc.carrierGuide, fileName, true);

    if (typeof pdfjsLib !== "undefined") {
      try {
        const { bytes } = carrierGuideDataUrlToBlob(doc.carrierGuide, "application/pdf");
        pdfjsLib.getDocument({ data: bytes }).promise.then(pdf => {
          const metaEl = container.querySelector("#carrier-guide-pdf-meta");
          if (metaEl) {
            metaEl.textContent = pdf.numPages > 1
              ? `Vista previa pág. 1 de ${pdf.numPages} — Clic para abrir PDF completo`
              : `1 página — Clic para abrir PDF completo`;
          }
          return pdf.getPage(1);
        }).then(page => {
          const canvas = container.querySelector("#carrier-guide-pdf-canvas");
          if (!canvas) return;
          const baseVp = page.getViewport({ scale: 1 });
          const targetScale = Math.min(1.6, 520 / Math.max(1, baseVp.width));
          const vp = page.getViewport({ scale: targetScale });
          canvas.width = vp.width;
          canvas.height = vp.height;
          const ctx = canvas.getContext("2d");
          return page.render({ canvasContext: ctx, viewport: vp }).promise.then(() => {
            canvas.classList.remove("hidden");
          });
        }).catch(err => {
          console.warn("Vista previa en miniatura de PDF omitida:", err);
        });
      } catch (err) {
        console.warn("No se pudo inicializar vista previa PDF:", err);
      }
    }
  } else {
    container.innerHTML = `
      <div style="font-weight: bold; margin-bottom: 8px; text-align: left;" class="label">Guía Transportadora:</div>
      <div style="display: flex; flex-direction: column; align-items: center; gap: 8px;">
        <img src="${doc.carrierGuide}" alt="Guía Transportadora" class="carrier-guide-img-preview" title="Ver imagen en tamaño completo" style="max-width: 100%; max-height: 250px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); object-fit: contain; cursor: pointer; transition: transform 0.2s ease;">
        <div style="display: flex; flex-wrap: wrap; justify-content: center; gap: 8px;">
          <button type="button" class="btn btn-secondary btn-sm btn-open-carrier-guide" style="display: inline-flex; align-items: center; gap: 6px;">
            <i data-lucide="external-link" style="width: 14px; height: 14px;"></i> Ver tamaño completo
          </button>
          <button type="button" class="btn btn-secondary btn-sm btn-download-carrier-guide" style="display: inline-flex; align-items: center; gap: 6px;">
            <i data-lucide="download" style="width: 14px; height: 14px;"></i> Descargar
          </button>
        </div>
      </div>
    `;
    const imgEl = container.querySelector(".carrier-guide-img-preview");
    if (imgEl) imgEl.onclick = () => openCarrierGuideInNewTab(doc.carrierGuide, false);
    const openBtn = container.querySelector(".btn-open-carrier-guide");
    if (openBtn) openBtn.onclick = () => openCarrierGuideInNewTab(doc.carrierGuide, false);
    const dlBtn = container.querySelector(".btn-download-carrier-guide");
    if (dlBtn) dlBtn.onclick = () => downloadCarrierGuideSupport(doc.carrierGuide, fileName, false);
  }

  if (typeof refreshIconsIn === "function") {
    refreshIconsIn(container);
  } else if (typeof lucide !== "undefined") {
    lucide.createIcons();
  }
}

let _isSubmittingStockExit = false;
let _currentExitIdempotencyKey = generateIdempotencyKey();

function resetStockExitForm() {
  currentExitItems = [];
  _currentExitIdempotencyKey = generateIdempotencyKey();
  if (typeof selectedSerialsSet !== "undefined" && selectedSerialsSet) {
    selectedSerialsSet.clear();
  }
  if (typeof availableSerialsForSelection !== "undefined") {
    availableSerialsForSelection = [];
  }
  const selectSerialsModal = document.getElementById("modal-select-serials");
  if (selectSerialsModal) selectSerialsModal.classList.add("hidden");

  const exitForm = document.getElementById("form-stock-exit");
  if (exitForm) exitForm.reset();

  // Limpiar explícitamente todos los campos de cliente, seriales ME, guía, orden y transportadora "Otra"
  [
    "exit-product-qty",
    "exit-product-obs",
    "exit-client-nombre",
    "exit-client-cedula",
    "exit-client-contacto",
    "exit-me-serials",
    "exit-venta-num",
    "exit-shipping-cost",
    "exit-carrier-guide-image"
  ].forEach(fid => {
    const el = document.getElementById(fid);
    if (el) el.value = "";
  });

  const carrierOtherInput = document.getElementById("exit-carrier-other");
  if (carrierOtherInput) {
    carrierOtherInput.value = "";
    carrierOtherInput.classList.add("hidden");
    carrierOtherInput.removeAttribute("required");
  }

  const ventaNumGroup = document.getElementById("group-exit-venta-num");
  if (ventaNumGroup) ventaNumGroup.classList.add("hidden");

  updateCarrierGuideFileInfoUI();

  const today = getLocalTodayYMD();
  document.getElementById("exit-date").value = today;

  // Cargar bodegas
  const whGlobal = document.getElementById("exit-warehouse-global");
  whGlobal.innerHTML = State.warehouses.map(w => `<option value="${w}">${w}</option>`).join("");

  // Cargar Puntos de Venta condicionales según la bodega seleccionada
  updateExitPveOptions();

  // Cargar productos ordenados alfabéticamente
  const prodSelect = document.getElementById("exit-product-select");
  const sortedProds = [...State.products].sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  prodSelect.innerHTML = `<option value="">Seleccione un producto...</option>` +
    sortedProds.map(p => `<option value="${p.sku}">${p.name}</option>`).join("");

  // Cargar Transportadoras
  const carrierSelect = document.getElementById("exit-carrier");
  carrierSelect.innerHTML = State.carriers.map(c => `<option value="${c}">${c}</option>`).join("") + `<option value="Otra">Otra</option>`;

  // Cargar Vendedores
  const sellerSelect = document.getElementById("exit-seller");
  sellerSelect.innerHTML = State.sellers.filter(s => s.active).map(s => `<option value="${s.name}">${s.name}</option>`).join("");

  // Disparar evento change de Punto de Venta para actualizar campos condicionales (# Venta / Orden No.)
  document.getElementById("exit-pve").dispatchEvent(new Event("change"));

  // Resetear sección ME y badges
  document.getElementById("exit-me-fields").classList.add("hidden");
  const catBadge = document.getElementById("exit-badge-category");
  catBadge.textContent = "—";
  catBadge.style.background = "";
  catBadge.style.color = "";
  const stockBadge = document.getElementById("exit-badge-stock");
  stockBadge.textContent = "Stock: —";
  stockBadge.style.background = "";
  stockBadge.style.color = "";

  const msHidden = document.getElementById("exit-mastershop");
  const msBtn = document.getElementById("btn-mastershop-toggle");
  if (msHidden && msBtn) {
    msHidden.value = "No";
    msBtn.textContent = "No";
    msBtn.classList.remove("btn-primary");
    msBtn.classList.add("btn-secondary");
  }

  const feHidden = document.getElementById("exit-factura-electronica");
  const feBtn = document.getElementById("btn-factura-electronica-toggle");
  if (feHidden && feBtn) {
    feHidden.value = "No";
    feBtn.textContent = "No";
    feBtn.classList.remove("btn-primary");
    feBtn.classList.add("btn-secondary");
  }

  // Adjuntar formato al input de precio de la fila de entrada
  const priceInput = document.getElementById("exit-product-price");
  priceInput.value = "";
  // Remover listeners anteriores clonando el nodo
  const freshPrice = priceInput.cloneNode(true);
  priceInput.parentNode.replaceChild(freshPrice, priceInput);
  attachPriceInputFormat(freshPrice);

  renderExitItemsTable();
}

function updateExitPveOptions() {
  const whSelect = document.getElementById("exit-warehouse-global");
  const pveSelect = document.getElementById("exit-pve");
  if (!whSelect || !pveSelect) return;

  const normStr = str => (str || "").trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  const whNorm = normStr(whSelect.value);

  // Almacenar el valor seleccionado actual si lo hay
  const prevVal = pveSelect.value;

  let allowed = [];
  if (whNorm === "bogota eladio") {
    allowed = State.pve.filter(pv => normStr(pv) === "bogota eladio");
    if (allowed.length === 0) allowed = ["Bogotá Eladio"];
  } else if (whNorm === "mercado libre full") {
    allowed = State.pve.filter(pv => normStr(pv) === "mercado libre full");
    if (allowed.length === 0) allowed = ["Mercado Libre Full"];
  } else if (whNorm === "bogota mediortopedicos") {
    allowed = State.pve.filter(pv => normStr(pv) === "bogota mediortopedicos");
    if (allowed.length === 0) allowed = ["Bogotá Mediortopedicos"];
  } else {
    // Grupo por defecto: todos los PVEs creados en el sistema excepto los exclusivos de bodega
    const exclusivePves = ["bogota eladio", "mercado libre full", "bogota mediortopedicos"];
    allowed = State.pve.filter(pv => !exclusivePves.includes(normStr(pv)));
  }

  pveSelect.innerHTML = allowed.map(pv => `<option value="${pv}">${pv}</option>`).join("");

  if (prevVal && allowed.includes(prevVal)) {
    pveSelect.value = prevVal;
  } else if (allowed.length > 0) {
    pveSelect.value = allowed[0];
  }
}

// Al seleccionar producto — actualizar badges de info
document.getElementById("exit-product-select").onchange = function() {
  const sku = this.value;
  const p = State.products.find(prod => prod.sku === sku);
  const globalWh = document.getElementById("exit-warehouse-global").value;
  const catBadge = document.getElementById("exit-badge-category");
  const stockBadge = document.getElementById("exit-badge-stock");

  if (p && globalWh) {
    const cleanSku = String(p.sku || "").trim();
    const cleanWh = String(globalWh || "").trim();
    catBadge.textContent = p.category;
    catBadge.style.background = "var(--accent-teal)";
    catBadge.style.color = "#fff";
    const stockData = getInventoryStock();
    const skuStockMap = stockData[cleanSku] || {};
    const stockQty = skuStockMap[cleanWh] || 0;

    const otherWhEntries = Object.entries(skuStockMap).filter(([w, q]) => w !== cleanWh && q > 0);
    const otherWhTotal = otherWhEntries.reduce((sum, [, q]) => sum + q, 0);

    stockBadge.textContent = otherWhTotal > 0
      ? `Stock: ${stockQty} uds (+${otherWhTotal} otras bod.)`
      : `Stock: ${stockQty} uds`;

    const tooltipLines = [`${cleanWh}: ${stockQty} uds`];
    if (p.category === "ME") {
      const availInWh = getAvailableSerials(cleanSku, cleanWh);
      if (availInWh.length > 0) {
        tooltipLines.push(`Seriales en ${cleanWh}: ${availInWh.join(", ")}`);
      }
    }
    if (otherWhEntries.length > 0) {
      tooltipLines.push("Otras bodegas: " + otherWhEntries.map(([w, q]) => `${w} (${q})`).join(", "));
    }
    stockBadge.title = tooltipLines.join("\n");
    
    // Responsive dynamic styling for stock badge
    const isDarkMode = document.body.classList.contains("dark-mode");
    if (isDarkMode) {
      stockBadge.style.background = stockQty === 0 ? "#742a2a" : "#22543d";
      stockBadge.style.color = "#ffffff";
    } else {
      stockBadge.style.background = stockQty === 0 ? "#fed7d7" : "#c6f6d5";
      stockBadge.style.color = stockQty === 0 ? "#c53030" : "#276749";
    }
  } else {
    catBadge.textContent = "—"; catBadge.style.background = ""; catBadge.style.color = "";
    stockBadge.textContent = "Stock: —"; stockBadge.style.background = ""; stockBadge.style.color = "";
    stockBadge.title = "";
  }
};

// Al cambiar bodega global
document.getElementById("exit-warehouse-global").onchange = function() {
  document.getElementById("exit-product-select").onchange();
  updateExitPveOptions();
  document.getElementById("exit-pve").dispatchEvent(new Event("change"));
};

// Al cambiar Punto de Venta
document.getElementById("exit-pve").addEventListener("change", function() {
  const pve = (this.value || "").trim().toLowerCase();
  const pveNorm = pve.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const carrierSelect = document.getElementById("exit-carrier");
  const sellerSelect = document.getElementById("exit-seller");
  const channelSelect = document.getElementById("exit-channel");

  const mlValues = ["mercado libre despacho", "mercado libre flex", "mercado libre full"];
  const isML = mlValues.includes(pve);
  const isFalabella = pve === "falabella" || pve === "falablle";
  const isExito = pve === "éxito" || pve === "exito" || pveNorm === "exito";

  if (isML || isFalabella || isExito) {
    document.getElementById("group-exit-venta-num").classList.remove("hidden");
    const lbl = document.querySelector("#group-exit-venta-num label");
    const inp = document.getElementById("exit-venta-num");
    if (isML) {
      lbl.innerHTML = '# Venta <span class="text-danger">*</span>';
      inp.placeholder = "Ingrese número de venta único";
    } else {
      lbl.innerHTML = 'Orden No. <span class="text-danger">*</span>';
      inp.placeholder = "Ingrese Orden No. única";
    }
  } else {
    document.getElementById("group-exit-venta-num").classList.add("hidden");
    document.getElementById("exit-venta-num").value = "";
  }

  function setSelectOrAdd(select, val) {
    if (!select) return;
    const norm = s => String(s || "").trim().normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const targetLower = String(val || "").trim().toLowerCase();
    const targetNorm = norm(val);
    let matchedValue = null;
    for (let i = 0; i < select.options.length; i++) {
      const optVal = select.options[i].value;
      if (String(optVal || "").trim().toLowerCase() === targetLower) {
        matchedValue = optVal;
        break;
      }
    }
    if (matchedValue === null) {
      for (let i = 0; i < select.options.length; i++) {
        const optVal = select.options[i].value;
        if (norm(optVal) === targetNorm) {
          matchedValue = optVal;
          break;
        }
      }
    }
    if (matchedValue !== null) {
      select.value = matchedValue;
    } else {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = val;
      select.appendChild(opt);
      select.value = val;
    }
    select.dispatchEvent(new Event("change"));
  }

  if (pve === "mercado libre despacho") {
    setSelectOrAdd(carrierSelect, "Mercado Libre Despacho");
    setSelectOrAdd(sellerSelect, "Mercado libre Despacho");
    setSelectOrAdd(channelSelect, "Mercado Libre");
  } else if (pve === "mercado libre flex") {
    setSelectOrAdd(carrierSelect, "Mercado Libre flex");
    setSelectOrAdd(sellerSelect, "Mercado libre flex");
    setSelectOrAdd(channelSelect, "Mercado Libre");
  } else if (pve === "mercado libre full") {
    setSelectOrAdd(carrierSelect, "Mercado Libre Full");
    setSelectOrAdd(sellerSelect, "Mercado libre Full");
    setSelectOrAdd(channelSelect, "Mercado Libre");
  } else if (isFalabella) {
    setSelectOrAdd(carrierSelect, "IBIS");
    setSelectOrAdd(sellerSelect, "Falabella");
    setSelectOrAdd(channelSelect, "Falabella");
  } else if (isExito) {
    setSelectOrAdd(carrierSelect, "Coordinadora");
    setSelectOrAdd(sellerSelect, "Éxito");
    setSelectOrAdd(channelSelect, "Éxito");
  }
});

// Remover espacios en número de venta / orden
document.getElementById("exit-venta-num").addEventListener("input", function() {
  this.value = this.value.replace(/\s+/g, '');
});

// Transportadora — mostrar campo libre si es "Otra"
document.getElementById("exit-carrier").onchange = function() {
  const otherInput = document.getElementById("exit-carrier-other");
  if (this.value === "Otra") {
    otherInput.classList.remove("hidden");
    otherInput.setAttribute("required", "true");
  } else {
    otherInput.classList.add("hidden");
    otherInput.removeAttribute("required");
  }
};

document.getElementById("exit-carrier-guide-image")?.addEventListener("change", updateCarrierGuideFileInfoUI);
document.getElementById("btn-clear-exit-form")?.addEventListener("click", resetStockExitForm);

// Botón Añadir ítem al documento
document.getElementById("btn-add-exit-item").onclick = function() {
  const sku = document.getElementById("exit-product-select").value;
  const qty = parseInt(document.getElementById("exit-product-qty").value) || 0;
  const price = parsePriceInput(document.getElementById("exit-product-price").value);
  const globalWh = document.getElementById("exit-warehouse-global").value;

  if (!sku) { showCustomAlert("Seleccione un producto."); return; }
  if (qty <= 0) { showCustomAlert("Ingrese una cantidad mayor a 0."); return; }
  if (!globalWh) { showCustomAlert("Seleccione una Bodega Origen."); return; }

  const p = State.products.find(prod => prod.sku === sku);
  if (!p) return;

  const stockData = getInventoryStock();
  const available = stockData[sku]?.[globalWh] || 0;
  const alreadyAdded = currentExitItems
    .filter(item => item.sku === sku && item.warehouse === globalWh)
    .reduce((sum, item) => sum + item.qty, 0);

  if (qty + alreadyAdded > available) {
    showCustomAlert(`Stock insuficiente en "${globalWh}". Disponible: ${available} uds, ya añadido: ${alreadyAdded} uds.`);
    return;
  }

  const notes = document.getElementById("exit-product-obs").value.trim();

  if (p.category === "ME") {
    openSelectSerialsModal(p, globalWh, qty, function(serials) {
      addExitItemWithSerials(p, qty, price, globalWh, notes, serials);
    });
  } else {
    addExitItemWithSerials(p, qty, price, globalWh, notes, null);
  }
};

function addExitItemWithSerials(p, qty, price, globalWh, notes, serials) {
  currentExitItems.push({ sku: p.sku, name: p.name, category: p.category, qty, price, warehouse: globalWh, notes, serials: serials || [] });

  // Mostrar sección ME si corresponde
  if (currentExitItems.some(item => item.category === "ME" || item.category === "Accesorios ME" || item.category === "T&M")) {
    document.getElementById("exit-me-fields").classList.remove("hidden");
    const serialsList = currentExitItems
      .filter(item => item.category === "ME" && item.serials)
      .flatMap(item => item.serials)
      .filter((v, i, a) => v && a.indexOf(v) === i);

    const tmBarcodes = currentExitItems
      .filter(item => item.category === "T&M")
      .map(item => {
        const p = State.products.find(prod => prod.sku === item.sku);
        return p ? p.barcode : "";
      })
      .filter((v, i, a) => v && a.indexOf(v) === i);

    document.getElementById("exit-me-serials").value = [...serialsList, ...tmBarcodes].join(", ");
  }

  // Limpiar fila de entrada
  document.getElementById("exit-product-select").value = "";
  document.getElementById("exit-product-qty").value = "";
  document.getElementById("exit-product-price").value = "";
  document.getElementById("exit-product-obs").value = "";
  const cat = document.getElementById("exit-badge-category");
  cat.textContent = "—";
  cat.style.background = "";
  cat.style.color = "";
  const stk = document.getElementById("exit-badge-stock");
  stk.textContent = "Stock: —";
  stk.style.background = "";
  stk.style.color = "";
  // Re-adjuntar formato después de limpiar
  const pp = document.getElementById("exit-product-price");
  const fresh = pp.cloneNode(true);
  pp.parentNode.replaceChild(fresh, pp);
  attachPriceInputFormat(fresh);

  renderExitItemsTable();
};

function renderExitItemsTable() {
  const tbody = document.querySelector("#table-exit-items tbody");
  tbody.innerHTML = "";

  const emptyState = document.getElementById("exit-empty-state");
  const footer = document.getElementById("exit-table-footer");
  const totalEl = document.getElementById("exit-total-value");

  if (currentExitItems.length === 0) {
    if (emptyState) emptyState.classList.remove("hidden");
    if (footer) footer.classList.add("hidden");
    return;
  }
  if (emptyState) emptyState.classList.add("hidden");
  if (footer) footer.classList.remove("hidden");

  let grandTotal = 0;

  currentExitItems.forEach((item, index) => {
    const subtotal = item.qty * item.price;
    grandTotal += subtotal;
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>
        <span class="text-bold">${item.name}</span><br>
        <span class="text-muted font-sm">${item.sku}</span>
        ${item.notes ? `<br><small class="text-muted font-sm">Obs: ${item.notes}</small>` : ""}
      </td>
      <td><span class="badge badge-teal">${item.category}</span></td>
      <td>${item.warehouse}</td>
      <td class="text-center"><span class="exit-qty-badge">${item.qty} uds</span></td>
      <td class="text-right">
        <input type="text" class="exit-item-price-input" data-index="${index}"
          inputmode="numeric" autocomplete="off"
          value="${formatPriceDisplay(item.price)}" placeholder="0"
          style="width:110px;padding:4px 8px;text-align:right;border-radius:6px;">
      </td>
      <td class="text-right text-bold" id="exit-subtotal-${index}" style="color:var(--accent-teal);">
        ${formatCurrency(subtotal)}
      </td>
      <td class="text-center">
        <button type="button" class="btn btn-danger btn-sm btn-del-exit-item" data-index="${index}">
          <i data-lucide="trash-2"></i>
        </button>
      </td>
    `;
    tbody.appendChild(tr);
  });

  if (totalEl) totalEl.textContent = formatCurrency(grandTotal);

  // Actualizar subtotal y total en tiempo real al editar precio
  document.querySelectorAll(".exit-item-price-input").forEach(input => {
    // Formato de miles mientras escribe
    attachPriceInputFormat(input);
    input.addEventListener("input", function() {
      const idx = parseInt(this.getAttribute("data-index"));
      currentExitItems[idx].price = parsePriceInput(this.value);
      const sub = currentExitItems[idx].qty * currentExitItems[idx].price;
      const cell = document.getElementById(`exit-subtotal-${idx}`);
      if (cell) cell.textContent = formatCurrency(sub);
      const total = currentExitItems.reduce((s, it) => s + it.qty * it.price, 0);
      if (totalEl) totalEl.textContent = formatCurrency(total);
    });
  });

  document.querySelectorAll(".btn-del-exit-item").forEach(btn => {
    btn.onclick = async function() {
      const idx = parseInt(this.getAttribute("data-index"));
      currentExitItems.splice(idx, 1);
      if (!currentExitItems.some(item => item.category === "ME" || item.category === "Accesorios ME" || item.category === "T&M")) {
        document.getElementById("exit-me-fields").classList.add("hidden");
      }
      renderExitItemsTable();
    };
  });
  lucide.createIcons();
}

// Submit Procesar Salida
document.getElementById("form-stock-exit").addEventListener("submit", async (e) => {
  e.preventDefault();
  const vfModalOpen = !document.getElementById("modal-venta-factura")?.classList.contains("hidden");
  if (_isSubmittingStockExit || _isProcessingVentaFactura || vfModalOpen) return;
  if (currentExitItems.length === 0) { showCustomAlert("Agregue al menos un producto."); return; }

  const exitFormEl = document.getElementById("form-stock-exit");
  const exitSubmitBtn = exitFormEl ? exitFormEl.querySelector('button[type="submit"]') : null;
  const exitClearBtn = document.getElementById("btn-clear-exit-form");
  const exitAddItemBtn = document.getElementById("btn-add-exit-item");
  const originalExitBtnHtml = exitSubmitBtn ? exitSubmitBtn.innerHTML : "";

  const date = document.getElementById("exit-date").value;
  const pve = document.getElementById("exit-pve").value;
  const whGlobal = document.getElementById("exit-warehouse-global").value;
  const notes = currentExitItems.map(item => item.notes).filter(n => n).join("; ");

  const hasMeProduct = currentExitItems.some(item => item.category === "ME" || item.category === "Accesorios ME" || item.category === "T&M");
  let client = "", carrier = "", shippingCost = 0, seller = "", channel = "", ean = "", mastershop = "No", facturaElectronica = "No", carrierGuide = "", carrierGuideName = "";
  let ventaNum = "";

  _isSubmittingStockExit = true;
  if (exitSubmitBtn) {
    exitSubmitBtn.disabled = true;
    exitSubmitBtn.setAttribute("aria-busy", "true");
    exitSubmitBtn.innerHTML = `<svg class="spin" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg> Procesando salida...`;
  }
  if (exitClearBtn) exitClearBtn.disabled = true;
  if (exitAddItemBtn) exitAddItemBtn.disabled = true;

  try {
    if (hasMeProduct) {
      const clNombre = document.getElementById("exit-client-nombre").value.trim().toUpperCase();
      const clCedula = document.getElementById("exit-client-cedula").value.trim();
      const clContacto = document.getElementById("exit-client-contacto").value.trim();
      
      if (!clNombre || !clCedula || !clContacto) {
        showCustomAlert("Para esta categoría los datos del cliente son requeridos (Nombre, Cédula y Contacto).");
        return;
      }
      client = `Nombre: ${clNombre} | Cédula: ${clCedula} | Contacto: ${clContacto}`;
      
      const carrierVal = document.getElementById("exit-carrier").value;
      carrier = carrierVal === "Otra" ? document.getElementById("exit-carrier-other").value.trim() : carrierVal;
      let scRaw = document.getElementById("exit-shipping-cost").value.replace(/\./g, "");
      shippingCost = parseFloat(scRaw) || 0;
      seller = document.getElementById("exit-seller").value;
      channel = document.getElementById("exit-channel").value;
      mastershop = document.getElementById("exit-mastershop").value;
      facturaElectronica = document.getElementById("exit-factura-electronica").value;
      ean = document.getElementById("exit-me-serials").value;

      const pveLower = (pve || "").trim().toLowerCase();
      const pveNorm = pveLower.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      const mlValues = ["mercado libre despacho", "mercado libre flex", "mercado libre full"];
      const isML = mlValues.includes(pveLower);
      const isFalabella = pveLower === "falabella" || pveLower === "falablle";
      const isExito = pveLower === "éxito" || pveLower === "exito" || pveNorm === "exito";

      if (isML || isFalabella || isExito) {
        ventaNum = document.getElementById("exit-venta-num").value.trim();
        const fieldName = isML ? "# Venta" : "Orden No.";
        
        if (!ventaNum) {
          showCustomAlert(`El campo ${fieldName} es obligatorio para el punto de venta seleccionado.`);
          return;
        }
        const exists = State.salidas.some(s => s.ventaNum === ventaNum);
        if (exists) {
          showCustomAlert(`No se puede guardar. El ${fieldName} ${ventaNum} ya ha sido registrado en otra salida (Venta duplicada).`);
          return;
        }
      }

      const fileInput = document.getElementById("exit-carrier-guide-image");
      if (fileInput && fileInput.files && fileInput.files[0]) {
        const file = fileInput.files[0];
        if (file.size > 10 * 1024 * 1024) {
          showCustomAlert("El archivo de soporte de la guía transportadora no puede superar los 10 MB.");
          return;
        }
        if (!isCarrierGuidePdfFile(file) && !isCarrierGuideImageFile(file)) {
          showCustomAlert("Formato no permitido. Adjunte una imagen o un archivo PDF como soporte de la guía transportadora.");
          return;
        }
        try {
          carrierGuide = await readCarrierGuideFileAsDataURL(file);
          carrierGuideName = file.name || (isCarrierGuidePdfFile(file) ? "guia_transporte.pdf" : "guia_transporte.jpg");
        } catch (error) {
          console.error("Error al procesar el soporte de la guía:", error);
          showCustomAlert(error.message || "Error al procesar el archivo de soporte de la guía transportadora.");
          return;
        }
      }
    }

    const requiresMandatoryInvoice = currentExitItems.some(
      item => item.category === "ME" || item.category === "Accesorios ME"
    );

    if (requiresMandatoryInvoice) {
      const clNombre = document.getElementById("exit-client-nombre").value.trim().toUpperCase();
      const clCedula = document.getElementById("exit-client-cedula").value.trim();
      const clContacto = document.getElementById("exit-client-contacto").value.trim();

      openVentaFacturaModal({
        date,
        warehouse: whGlobal,
        pve,
        items: currentExitItems.map(it => ({
          ...it,
          serials: Array.isArray(it.serials) ? [...it.serials] : []
        })),
        client,
        clNombre,
        clCedula,
        clContacto,
        carrier,
        carrierGuide,
        carrierGuideName,
        shippingCost,
        seller,
        channel,
        mastershop,
        facturaElectronica,
        ean,
        notes,
        ventaNum
      });
      return;
    }

    if (!_currentExitIdempotencyKey) {
      _currentExitIdempotencyKey = generateIdempotencyKey();
    }

    const salidaPayload = {
      date,
      warehouse: whGlobal,
      pve,
      items: currentExitItems.map(it => ({
        ...it,
        serials: Array.isArray(it.serials) ? [...it.serials] : []
      })),
      client,
      carrier,
      carrierGuide,
      carrierGuideName,
      shippingCost,
      seller,
      channel,
      mastershop,
      facturaElectronica,
      ean,
      notes,
      ventaNum
    };

    _activeTransactionalWrites++;
    try {
      const res = await fetch('/api/salidas/create-atomic', {
        method: 'POST',
        credentials: 'same-origin',
        headers: {
          'Content-Type': 'application/json',
          'X-Idempotency-Key': _currentExitIdempotencyKey
        },
        body: JSON.stringify({
          idempotency_key: _currentExitIdempotencyKey,
          salida: salidaPayload
        })
      });

      const resData = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 409) {
          _currentExitIdempotencyKey = generateIdempotencyKey();
          fetchInitialState(false);
        }
        showCustomAlert(resData.error || "No fue posible procesar la salida. Verifique stock e intente nuevamente.", "error");
        return;
      }

      const persistedSalida = resData.salida || { ...salidaPayload, id: resData.salida_id };
      const liveSalida = { ...persistedSalida };
      if (liveSalida.carrierGuide === "__LAZY_IMAGE__" && carrierGuide) {
        liveSalida.carrierGuide = carrierGuide;
      }
      upsertStateRecord("salidas", liveSalida, "id", persistedSalida);
      updateSummaryWidget();
      resetStockExitForm();
      showCustomAlert(`✅ Salida ${persistedSalida.id} procesada con éxito.`);
    } finally {
      _activeTransactionalWrites = Math.max(0, _activeTransactionalWrites - 1);
    }
  } catch (err) {
    console.error("Error al procesar salida:", err);
    showCustomAlert("Error de conexión al procesar la salida. Puede reintentar de forma segura sin duplicar.", "error");
  } finally {
    _isSubmittingStockExit = false;
    if (exitSubmitBtn) {
      exitSubmitBtn.disabled = false;
      exitSubmitBtn.removeAttribute("aria-busy");
      exitSubmitBtn.innerHTML = originalExitBtnHtml;
      refreshIconsIn(exitSubmitBtn);
    }
    if (exitClearBtn) exitClearBtn.disabled = false;
    if (exitAddItemBtn) exitAddItemBtn.disabled = false;
  }
});

document.getElementById("btn-mastershop-toggle").addEventListener("click", function() {
  const hiddenInput = document.getElementById("exit-mastershop");
  if (hiddenInput.value === "No") {
    hiddenInput.value = "Si";
    this.textContent = "Sí";
    this.classList.remove("btn-secondary");
    this.classList.add("btn-primary");
  } else {
    hiddenInput.value = "No";
    this.textContent = "No";
    this.classList.remove("btn-primary");
    this.classList.add("btn-secondary");
  }
});

document.getElementById("btn-factura-electronica-toggle").addEventListener("click", function() {
  const hiddenInput = document.getElementById("exit-factura-electronica");
  if (hiddenInput.value === "No") {
    hiddenInput.value = "Si";
    this.textContent = "Sí";
    this.classList.remove("btn-secondary");
    this.classList.add("btn-primary");
  } else {
    hiddenInput.value = "No";
    this.textContent = "No";
    this.classList.remove("btn-primary");
    this.classList.add("btn-secondary");
  }
});


// ==========================================================================
// MÓDULO TRASLADO MERCANCÍA (TRANSACCIONAL Y MODIFICABLE)
// ==========================================================================
let currentTransferItems = []; // [{sku, name, qty}]

function resetStockTransferForm() {
  currentTransferItems = [];
  document.getElementById("form-stock-transfer").reset();

  const today = getLocalTodayYMD();
  document.getElementById("transfer-date").value = today;

  // Selects
  const originWh = document.getElementById("transfer-origin-wh");
  originWh.dataset.prevOrigin = "";
  originWh.innerHTML = `<option value="">Seleccione origen...</option>` + 
    State.warehouses.map(w => `<option value="${w}">${w}</option>`).join("");

  const destWh = document.getElementById("transfer-dest-wh");
  destWh.innerHTML = `<option value="">Seleccione destino...</option>` + 
    State.warehouses.map(w => `<option value="${w}">${w}</option>`).join("");

  const sortedProdsT = [...State.products].sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  const prodSelect = document.getElementById("transfer-product-select");
  prodSelect.innerHTML = `<option value="">Seleccione un producto...</option>` +
    sortedProdsT.map(p => `<option value="${p.sku}">${p.name}</option>`).join("");

  // Botón y Título
  document.getElementById("transfer-form-title").textContent = "Nuevo Registro de Traslado";
  document.getElementById("transfer-edit-id").value = "";
  document.getElementById("btn-save-transfer").innerHTML = `<i data-lucide="save"></i> Procesar Traslado`;

  renderTransferItemsTable();
}

// Al cambiar bodega de origen, filtrar bodega de destino
document.getElementById("transfer-origin-wh").onchange = function() {
  const originVal = this.value;
  const destWh = document.getElementById("transfer-dest-wh");
  const destVal = destWh.value;

  if (this.dataset.prevOrigin && this.dataset.prevOrigin !== originVal && currentTransferItems.length > 0) {
    currentTransferItems = [];
    renderTransferItemsTable();
  }
  this.dataset.prevOrigin = originVal;

  destWh.innerHTML = `<option value="">Seleccione destino...</option>` + 
    State.warehouses
      .filter(w => w !== originVal)
      .map(w => `<option value="${w}">${w}</option>`).join("");
      
  if (destVal && destVal !== originVal) {
    destWh.value = destVal;
  }
};

// Al cambiar bodega de destino, filtrar bodega de origen
document.getElementById("transfer-dest-wh").onchange = function() {
  const destVal = this.value;
  const originWh = document.getElementById("transfer-origin-wh");
  const originVal = originWh.value;

  originWh.innerHTML = `<option value="">Seleccione origen...</option>` + 
    State.warehouses
      .filter(w => w !== destVal)
      .map(w => `<option value="${w}">${w}</option>`).join("");
      
  if (originVal && originVal !== destVal) {
    originWh.value = originVal;
  }
};

// Botón añadir producto a traslado
document.getElementById("btn-add-transfer-item").onclick = function() {
  const sku = document.getElementById("transfer-product-select").value;
  const qty = parseInt(document.getElementById("transfer-product-qty").value) || 0;
  const orig = document.getElementById("transfer-origin-wh").value;

  if (!orig) {
    showCustomAlert("Por favor seleccione primero la bodega de origen.");
    return;
  }
  if (!sku) {
    showCustomAlert("Por favor seleccione un producto.");
    return;
  }
  if (qty <= 0) {
    showCustomAlert("Ingrese una cantidad válida.");
    return;
  }

  const p = State.products.find(prod => prod.sku === sku);
  if (p) {
    // Validar stock disponible
    const stockData = getInventoryStock();
    const available = stockData[sku]?.[orig] || 0;

    const alreadyAdded = currentTransferItems
      .filter(item => item.sku === sku)
      .reduce((sum, item) => sum + item.qty, 0);

    if (qty + alreadyAdded > available) {
      showCustomAlert(`Stock insuficiente en bodega origen "${orig}". Disponible: ${available} uds.`);
      return;
    }

    if (p.category === "ME") {
      openSelectSerialsModal(p, orig, qty, function(serials) {
        addTransferItemWithSerials(p, qty, serials);
      });
    } else {
      addTransferItemWithSerials(p, qty, null);
    }
  }
};

function addTransferItemWithSerials(p, qty, serials) {
  const exist = currentTransferItems.find(item => item.sku === p.sku);
  if (exist) {
    exist.qty += qty;
    if (serials) exist.serials = (exist.serials || []).concat(serials);
  } else {
    currentTransferItems.push({ sku: p.sku, name: p.name, qty: qty, serials: serials || [] });
  }
  
  // Reset fila
  document.getElementById("transfer-product-select").value = "";
  document.getElementById("transfer-product-qty").value = "";

  renderTransferItemsTable();
}

function renderTransferItemsTable() {
  const tbody = document.querySelector("#table-transfer-items tbody");
  tbody.innerHTML = "";

  currentTransferItems.forEach((item, index) => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${item.name}</td>
      <td><span class="text-bold">${item.sku}</span></td>
      <td>${item.qty} uds</td>
      <td>
        <button type="button" class="btn btn-danger btn-sm btn-del-transfer-item" data-index="${index}"><i data-lucide="trash"></i></button>
      </td>
    `;
    tbody.appendChild(tr);
  });

  document.querySelectorAll(".btn-del-transfer-item").forEach(btn => {
    btn.onclick = async function() {
      const idx = parseInt(this.getAttribute("data-index"));
      currentTransferItems.splice(idx, 1);
      renderTransferItemsTable();
    };
  });
  lucide.createIcons();
}

// Submit Procesar Traslado (Creación / Modificación)
document.getElementById("form-stock-transfer").addEventListener("submit", async (e) => {
  e.preventDefault();
  if (currentTransferItems.length === 0) {
    showCustomAlert("Agregue al menos un producto a trasladar.");
    return;
  }

  const date = document.getElementById("transfer-date").value;
  const origin = String(document.getElementById("transfer-origin-wh").value || "").trim();
  const dest = String(document.getElementById("transfer-dest-wh").value || "").trim();
  const editId = document.getElementById("transfer-edit-id").value;

  if (origin === dest) {
    showCustomAlert("Las bodegas de origen y destino deben ser diferentes.");
    return;
  }

  const existingTransfer = editId ? State.traslados.find(t => t.id === editId) : null;
  const id = editId || `TRA-${getNextFolio(State.traslados)}`;
  const transferDoc = {
    id,
    date,
    originWarehouse: origin,
    destWarehouse: dest,
    createdAt: existingTransfer?.createdAt || new Date().toISOString(),
    items: currentTransferItems.map(it => ({
      ...it,
      sku: String(it.sku || "").trim(),
      serials: Array.isArray(it.serials) ? it.serials.map(s => String(s || "").trim()).filter(Boolean) : []
    }))
  };

  _activeTransactionalWrites++;
  try {
    const res = await fetch(`/api/traslados/${encodeURIComponent(id)}`, {
      method: "PUT",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(transferDoc)
    });
    const resData = await res.json().catch(() => ({}));
    if (!res.ok) {
      showCustomAlert(resData.error || "No fue posible guardar el traslado en el servidor.", "error");
      return;
    }
    upsertStateRecord("traslados", resData.document || transferDoc, "id");
    updateSummaryWidget();
    resetStockTransferForm();
    showCustomAlert(editId ? `Traslado ${id} modificado con éxito.` : `Documento de Traslado ${id} creado con éxito.`);
  } catch (err) {
    console.error("Error guardando traslado:", err);
    showCustomAlert("Error de conexión al guardar el traslado.", "error");
  } finally {
    _activeTransactionalWrites = Math.max(0, _activeTransactionalWrites - 1);
  }
});


// ==========================================================================
// MÓDULO PEDIDO - SIMULADOR LOGÍSTICO Y SEMÁFORO
// ==========================================================================
let currentSimItems = []; // [{sku, name, cbmPerBox, boxQty, qtyRequested, boxesReq, totalCbm}]

function renderSimulationTable() {
  const tbody = document.querySelector("#table-sim-items tbody");
  tbody.innerHTML = "";

  let totalSimCbm = 0;
  let totalSimBoxes = 0;
  let totalSimWeightKg = 0;

  currentSimItems.forEach((item, index) => {
    const p = State.products.find(prod => prod.sku === item.sku);
    const unitWeight = parseFloat(p?.weight ?? item.unitWeight) || 0;
    item.unitWeight = unitWeight;
    item.totalWeightKg = item.qtyRequested * unitWeight;

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${item.name} (${item.sku})</td>
      <td>${item.cbmPerBox.toFixed(6)} m³</td>
      <td>${item.boxQty} uds</td>
      <td>
        <input type="number" class="sim-qty-input" data-index="${index}" value="${item.qtyRequested}" style="width: 100px; padding: 4px 8px;" min="1">
      </td>
      <td>${item.boxesReq}</td>
      <td class="text-bold">${item.totalCbm.toFixed(6)} m³</td>
      <td>
        <button type="button" class="btn btn-danger btn-sm btn-del-sim-item" data-index="${index}"><i data-lucide="trash"></i></button>
      </td>
    `;
    tbody.appendChild(tr);

    totalSimCbm += item.totalCbm;
    totalSimBoxes += item.boxesReq;
    totalSimWeightKg += item.totalWeightKg;
  });

  const totalSimWeightTon = totalSimWeightKg / 1000;

  document.getElementById("sim-total-cbm").textContent = `${totalSimCbm.toFixed(6)} m³`;
  const weightEl = document.getElementById("sim-total-weight");
  if (weightEl) {
    weightEl.textContent = `${totalSimWeightKg.toLocaleString("es-CO", { minimumFractionDigits: 2, maximumFractionDigits: 2 })} Kg / ${totalSimWeightTon.toLocaleString("es-CO", { minimumFractionDigits: 3, maximumFractionDigits: 3 })} Ton`;
  }
  document.getElementById("sim-total-boxes").textContent = totalSimBoxes;

  // Actualizar semáforo in-line
  updateLogisticsTrafficLight(totalSimCbm);

  // Load select of products for simulation
  const select = document.getElementById("sim-product-select");
  const sortedProdsSim = [...State.products].sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  select.innerHTML = `<option value="">Seleccione un producto...</option>` +
    sortedProdsSim.map(p => `<option value="${p.sku}">${p.name}</option>`).join("");

  // Listeners de cantidad in-line
  document.querySelectorAll(".sim-qty-input").forEach(input => {
    input.onchange = function() {
      const idx = parseInt(this.getAttribute("data-index"));
      const newQty = parseInt(this.value) || 1;
      
      const item = currentSimItems[idx];
      item.qtyRequested = newQty;
      item.boxesReq = Math.ceil(newQty / item.boxQty);
      item.totalCbm = item.boxesReq * item.cbmPerBox;
      
      renderSimulationTable();
    };
  });

  document.querySelectorAll(".btn-del-sim-item").forEach(btn => {
    btn.onclick = async function() {
      const idx = parseInt(this.getAttribute("data-index"));
      currentSimItems.splice(idx, 1);
      renderSimulationTable();
    };
  });

  renderSavedSimulationsList();
  lucide.createIcons();
}

// Añadir item a la simulación
document.getElementById("btn-add-sim-item").onclick = function() {
  const sku = document.getElementById("sim-product-select").value;
  const qty = parseInt(document.getElementById("sim-product-qty").value) || 0;

  if (!sku) {
    showCustomAlert("Por favor seleccione un producto.");
    return;
  }
  if (qty <= 0) {
    showCustomAlert("Ingrese una cantidad válida mayor a 0.");
    return;
  }

  const p = State.products.find(prod => prod.sku === sku);
  if (p) {
    const cbmBox = calculateProductCBM(p.height, p.width, p.length, p.boxQty);
    const boxes = Math.ceil(qty / p.boxQty);
    const totalCbm = boxes * cbmBox;

    const exist = currentSimItems.find(item => item.sku === sku);
    if (exist) {
      exist.qtyRequested += qty;
      exist.boxesReq = Math.ceil(exist.qtyRequested / p.boxQty);
      exist.totalCbm = exist.boxesReq * exist.cbmPerBox;
    } else {
      currentSimItems.push({
        sku: p.sku,
        name: p.name,
        cbmPerBox: cbmBox,
        boxQty: p.boxQty,
        qtyRequested: qty,
        boxesReq: boxes,
        totalCbm: totalCbm
      });
    }

    document.getElementById("sim-product-select").value = "";
    document.getElementById("sim-product-qty").value = "";

    renderSimulationTable();
  }
};

// Lógica de semáforo logística e iconos didácticos
function updateLogisticsTrafficLight(cbm) {
  const tl = document.getElementById("sim-traffic-light");
  const icon = document.getElementById("sim-traffic-icon");
  const title = document.getElementById("sim-traffic-title");
  const desc = document.getElementById("sim-traffic-desc");

  // Resetear clases
  tl.className = "traffic-light-widget";

  if (cbm <= 0) {
    icon.textContent = "📦";
    title.textContent = "Sin Carga";
    desc.textContent = "Ingrese productos al simulador para iniciar el cálculo volumétrico.";
    tl.classList.add("traffic-green");
    return;
  }

  if (cbm < 15.00) {
    // 0 a 14.99 CBM -> Paquete Suelto (Green)
    icon.textContent = "📦";
    title.textContent = "Paquete Suelto (Consolidado LCL)";
    desc.textContent = `Eficiente para consolidado LCL. El volumen total es ${cbm.toFixed(3)} m³.`;
    tl.classList.add("traffic-green");
  } else if (cbm >= 15.00 && cbm < 20.00) {
    // 15 a 19.99 CBM -> Transición (Yellow)
    icon.textContent = "⚠️";
    title.textContent = "Zona de Transición Ineficiente";
    desc.textContent = `Demasiado grande para consolidado rentable pero inferior a un contenedor completo 20 FT (${cbm.toFixed(3)} m³). Considere subir a 20 CBM.`;
    tl.classList.add("traffic-yellow");
  } else if (cbm >= 20.00 && cbm < 34.00) {
    // 20 a 33.99 CBM -> Contenedor 20 FT (Green, reset to green)
    icon.textContent = "🛳️";
    title.textContent = "Contenedor 20 FT (FCL)";
    desc.textContent = `Óptimo para 1 Contenedor Completo de 20 FT. Capacidad recomendada: 33 CBM. Volumen actual: ${cbm.toFixed(3)} m³.`;
    tl.classList.add("traffic-green");
  } else if (cbm >= 34.00 && cbm < 68.00) {
    // 34 a 67.99 CBM -> Contenedor 40 FT (Green)
    icon.textContent = "🚢";
    title.textContent = "Contenedor 40 FT High Cube (FCL)";
    desc.textContent = `Óptimo para 1 Contenedor Completo de 40 FT. Capacidad recomendada: 68 CBM. Volumen actual: ${cbm.toFixed(3)} m³.`;
    tl.classList.add("traffic-green");
  } else {
    // 68+ CBM -> Contenedores múltiples (Blue / Especial)
    icon.textContent = "⛴️⛴️";
    title.textContent = "Múltiples Contenedores";
    desc.textContent = `El volumen de ${cbm.toFixed(3)} m³ requiere combinación de contenedores de 40 FT y 20 FT.`;
    tl.classList.add("traffic-blue");
  }
}

// Botón Limpiar simulación
document.getElementById("btn-clear-sim").onclick = function() {
  currentSimItems = [];
  renderSimulationTable();
};

// Botón Guardar simulación
document.getElementById("btn-save-sim").onclick = function() {
  if (currentSimItems.length === 0) {
    showCustomAlert("Simulación vacía. Agregue productos antes de guardar.");
    return;
  }

  const cbmStr = document.getElementById("sim-total-cbm").textContent;
  const weightStr = document.getElementById("sim-total-weight") ? document.getElementById("sim-total-weight").textContent : "0.00 Kg / 0.000 Ton";
  const boxes = parseInt(document.getElementById("sim-total-boxes").textContent);
  
  // Extraer estado actual del semáforo
  const title = document.getElementById("sim-traffic-title").textContent;
  const icon = document.getElementById("sim-traffic-icon").textContent;

  const simName = prompt("Ingrese un nombre para esta simulación:", "Simulación");
  if (simName === null) return; // Cancelado

  const simId = `SIM-${Date.now().toString().substring(8)}`;
  State.simulations.push({
    id: simId,
    name: simName.trim() || "Simulación",
    date: new Date().toISOString().split("T")[0],
    cbm: cbmStr,
    weight: weightStr,
    boxes: boxes,
    method: title,
    icon: icon,
    items: [...currentSimItems]
  });

  State.save();
  renderSavedSimulationsList();
  showCustomAlert(`Simulación ${simId} guardada con éxito.`);
};

// Botón Exportar a PDF
document.getElementById("btn-export-sim-pdf").onclick = function() {
  if (currentSimItems.length === 0) {
    showCustomAlert("Simulación vacía. Agregue productos antes de exportar.");
    return;
  }

  const simName = prompt("Ingrese el nombre de la simulación para el PDF:", "Simulación de Importación");
  if (simName === null) return; // Cancelado

  const cbmStr = document.getElementById("sim-total-cbm").textContent;
  const weightStr = document.getElementById("sim-total-weight") ? document.getElementById("sim-total-weight").textContent : "0.00 Kg / 0.000 Ton";
  const boxes = document.getElementById("sim-total-boxes").textContent;
  const title = document.getElementById("sim-traffic-title").textContent;
  const icon = document.getElementById("sim-traffic-icon").textContent;
  const dateStr = new Date().toLocaleDateString();

  // Buscar el logo de la empresa en el DOM
  const logoImg = document.querySelector('.sidebar-logo-container img');
  const logoSrc = logoImg ? logoImg.src : '';

  // Generar filas de la tabla
  let tableRows = '';
  currentSimItems.forEach(item => {
    tableRows += `
      <tr style="border-bottom: 1px solid #eee;">
        <td style="padding: 8px;">${item.name}</td>
        <td style="padding: 8px; text-align: center;">${item.cbmPerBox.toFixed(4)}</td>
        <td style="padding: 8px; text-align: center;">${item.boxQty}</td>
        <td style="padding: 8px; text-align: center;">${item.qtyRequested}</td>
        <td style="padding: 8px; text-align: center;">${item.boxesReq}</td>
        <td style="padding: 8px; text-align: right;">${item.totalCbm.toFixed(4)}</td>
      </tr>
    `;
  });

  const pdfContainer = document.createElement("div");
  pdfContainer.style.padding = "30px";
  pdfContainer.style.fontFamily = "'Poppins', sans-serif";
  pdfContainer.style.color = "#333";
  pdfContainer.innerHTML = `
    <div style="text-align: center; margin-bottom: 30px;">
      ${logoSrc ? `<img src="${logoSrc}" alt="Logo" style="max-height: 160px; margin-bottom: 15px;">` : ''}
      <h2 style="margin: 0; color: #2c3e50;">${simName}</h2>
      <p style="margin: 5px 0 0 0; color: #7f8c8d;">Fecha: ${dateStr}</p>
    </div>
    
    <div style="margin-bottom: 30px; display: flex; justify-content: space-between; background: #f8f9fa; padding: 15px; border-radius: 8px;">
      <div>
        <strong>Volumen Consolidado:</strong> <span style="color: #0d6efd; font-weight: 600;">${cbmStr}</span><br>
        <strong>Peso de la Importación:</strong> <span style="color: #0f766e; font-weight: 600;">${weightStr}</span><br>
        <strong>Cajas Totales:</strong> <span style="font-weight: 600;">${boxes}</span>
      </div>
      <div style="text-align: right;">
        <strong>Recomendación Logística:</strong><br>
        <span style="font-size: 1.2em;">${icon} ${title}</span>
      </div>
    </div>

    <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
      <thead>
        <tr style="background-color: #e9ecef; border-bottom: 2px solid #dee2e6;">
          <th style="padding: 10px; text-align: left;">Producto</th>
          <th style="padding: 10px; text-align: center;">CBM/Caja</th>
          <th style="padding: 10px; text-align: center;">Unids/Caja</th>
          <th style="padding: 10px; text-align: center;">Pedidas</th>
          <th style="padding: 10px; text-align: center;">Cajas</th>
          <th style="padding: 10px; text-align: right;">CBM Total</th>
        </tr>
      </thead>
      <tbody>
        ${tableRows}
      </tbody>
    </table>
    
    <div style="margin-top: 50px; text-align: center; font-size: 10px; color: #aaa;">
      <p>Documento generado automáticamente por Inventario 360°</p>
    </div>
  `;

  const opt = {
    margin:       10,
    filename:     `Simulacion_${simName.replace(/\s+/g, '_')}_${new Date().getTime()}.pdf`,
    image:        { type: 'jpeg', quality: 0.98 },
    html2canvas:  { scale: 2, useCORS: true },
    jsPDF:        { unit: 'mm', format: 'a4', orientation: 'portrait' }
  };

  html2pdf().set(opt).from(pdfContainer).save();
};

function renderSavedSimulationsList() {
  const ul = document.getElementById("list-saved-simulations");
  ul.innerHTML = "";

  State.simulations.forEach(sim => {
    const li = document.createElement("li");
    li.className = "list-group-item";
    li.innerHTML = `
      <div>
        <strong>${sim.name || sim.id}</strong> <span class="text-muted font-sm">(${sim.id})</span> - ${sim.date}<br>
        <span class="font-sm text-muted">${sim.icon} ${sim.method} | ${sim.cbm}</span>
      </div>
      <div>
        <button class="btn btn-secondary btn-sm btn-load-sim" data-id="${sim.id}"><i data-lucide="folder-open"></i></button>
        <button class="btn btn-danger btn-sm btn-del-sim" data-id="${sim.id}"><i data-lucide="trash"></i></button>
      </div>
    `;
    ul.appendChild(li);
  });

  document.querySelectorAll(".btn-load-sim").forEach(btn => {
    btn.onclick = async function() {
      const id = this.getAttribute("data-id");
      const sim = State.simulations.find(s => s.id === id);
      if (sim) {
        currentSimItems = [...sim.items];
        renderSimulationTable();
        showCustomAlert(`Cargada la simulación ${id}`);
      }
    };
  });

  document.querySelectorAll(".btn-del-sim").forEach(btn => {
    btn.onclick = async function() {
      const id = this.getAttribute("data-id");
      if (await showCustomConfirm(`¿Eliminar la simulación ${id}?`)) {
        State.simulations = State.simulations.filter(s => s.id !== id);
        State.save();
        renderSavedSimulationsList();
      }
    };
  });
  lucide.createIcons();
}

// ==========================================================================
// MÓDULO STOCK BÁSICO
// ==========================================================================
let activeStockBasicFilters = { categories: [], warehouses: [], products: [], productName: "" };
let stockBasicSortCol = "producto";
let stockBasicSortOrder = "asc";

function syncStockBasicSortIcons() {
  ["producto", "categoria", "total"].forEach(col => {
    const iconEl = document.getElementById(`sort-icon-stock-basic-${col}`);
    if (!iconEl) return;
    if (col === stockBasicSortCol) {
      iconEl.textContent = stockBasicSortOrder === "asc" ? "▲" : "▼";
    } else {
      iconEl.textContent = "";
    }
  });
}

window.toggleStockBasicSort = function(col) {
  if (!["producto", "categoria", "total"].includes(col)) return;
  if (stockBasicSortCol === col) {
    stockBasicSortOrder = stockBasicSortOrder === "asc" ? "desc" : "asc";
  } else {
    stockBasicSortCol = col;
    stockBasicSortOrder = col === "total" ? "desc" : "asc";
  }
  syncStockBasicSortIcons();
  renderStockBasicTable();
};

function computeStockBasicRowData(p, stockData, isConsolidated, warehousesToList, baseWarehouses) {
  const cleanSku = String((p && p.sku) || "").trim();
  const skuStockMap = stockData[cleanSku] || {};

  let includedWarehouses;
  if (isConsolidated) {
    const extraWarehouses = Object.keys(skuStockMap)
      .map(w => String(w || "").trim())
      .filter(w => w && !baseWarehouses.includes(w) && (Number(skuStockMap[w]) || 0) !== 0);
    includedWarehouses = [...baseWarehouses, ...extraWarehouses];
  } else {
    includedWarehouses = warehousesToList;
  }

  let totalStock = 0;
  const breakdown = includedWarehouses.map(w => {
    const cleanWh = String(w || "").trim();
    const qty = Number(skuStockMap[cleanWh]) || 0;
    totalStock += qty;
    const serials = (p && p.category === "ME") ? getAvailableSerials(cleanSku, cleanWh) : [];
    return { warehouse: cleanWh, qty, serials };
  });

  return {
    product: p,
    sku: cleanSku,
    isConsolidated,
    bodegaLabel: isConsolidated ? "GLOBAL" : includedWarehouses.join(", "),
    totalStock,
    breakdown
  };
}

function updateStockBasicProductOptions() {
  const catSelect = document.getElementById("stock-basic-filter-categories");
  const prodSelect = document.getElementById("stock-basic-filter-products");
  if (!catSelect || !prodSelect) return;
  const selectedCats = Array.from(catSelect.selectedOptions).map(o => o.value);
  const prevSelected = Array.from(prodSelect.selectedOptions).map(o => o.value);
  let filteredProds = State.products;
  if (selectedCats.length > 0) {
    filteredProds = State.products.filter(p => selectedCats.includes(p.category));
  }
  const sortedProds = [...filteredProds].sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  prodSelect.innerHTML = sortedProds.map(p => `<option value="${p.sku}">${p.name}</option>`).join("");
  Array.from(prodSelect.options).forEach(opt => {
    if (prevSelected.includes(opt.value)) opt.selected = true;
  });
  if (typeof syncCustomMultiSelect === "function") syncCustomMultiSelect(prodSelect);
}

function initStockBasicFilters() {
  const whSelect = document.getElementById("stock-basic-filter-warehouses");
  const prevWh = Array.from(whSelect.selectedOptions).map(o => o.value);
  whSelect.innerHTML = State.warehouses.map(w => `<option value="${w}">${w}</option>`).join("");
  Array.from(whSelect.options).forEach(opt => {
    if (prevWh.includes(opt.value)) opt.selected = true;
  });

  const catSelect = document.getElementById("stock-basic-filter-categories");
  if (catSelect) {
    catSelect.onchange = function() {
      updateStockBasicProductOptions();
    };
  }

  updateStockBasicProductOptions();
  syncStockBasicSortIcons();
  if (typeof syncAllCustomMultiSelects === "function") syncAllCustomMultiSelects();
}

function renderStockBasicTable() {
  const tbody = document.querySelector("#table-stock-basic tbody");
  if (!tbody) return;
  tbody.innerHTML = "";

  const stockData = getInventoryStock();

  let productsToDisplay = [...(State.products || [])];
  if (activeStockBasicFilters.products.length > 0) {
    productsToDisplay = productsToDisplay.filter(p => p && activeStockBasicFilters.products.includes(p.sku));
  }
  if (activeStockBasicFilters.categories.length > 0) {
    productsToDisplay = productsToDisplay.filter(p => p && activeStockBasicFilters.categories.includes(p.category));
  }
  if (activeStockBasicFilters.productName) {
    const searchName = activeStockBasicFilters.productName;
    const norm = str => str ? str.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase() : "";
    productsToDisplay = productsToDisplay.filter(p => p && (norm(p.name).includes(searchName) || norm(p.sku).includes(searchName)));
  }

  const baseWarehouses = Array.from(
    new Set((State.warehouses || []).map(w => String(w || "").trim()).filter(Boolean))
  );
  const selectedWarehousesNorm = new Set(
    (activeStockBasicFilters.warehouses || []).map(w => String(w || "").trim()).filter(Boolean)
  );
  const isConsolidated = selectedWarehousesNorm.size === 0;
  const warehousesToList = isConsolidated
    ? baseWarehouses
    : baseWarehouses.filter(w => selectedWarehousesNorm.has(w));

  const viewModeLabel = document.getElementById("stock-basic-view-mode-label");
  if (viewModeLabel) {
    if (isConsolidated) {
      viewModeLabel.textContent = "Vista Consolidada";
      viewModeLabel.className = "badge badge-success font-sm";
    } else {
      viewModeLabel.textContent = `Filtrado por: ${warehousesToList.join(", ")}`;
      viewModeLabel.className = "badge badge-primary font-sm";
    }
  }

  const computedRows = productsToDisplay.map(p =>
    computeStockBasicRowData(p, stockData, isConsolidated, warehousesToList, baseWarehouses)
  );

  computedRows.sort((a, b) => {
    let cmp = 0;
    if (stockBasicSortCol === "total") {
      cmp = a.totalStock - b.totalStock;
    } else if (stockBasicSortCol === "categoria") {
      cmp = String(a.product.category || "").localeCompare(String(b.product.category || ""), "es", { sensitivity: "base" });
    } else {
      cmp = String(a.product.name || "").localeCompare(String(b.product.name || ""), "es", { sensitivity: "base" });
    }
    if (cmp !== 0) {
      return stockBasicSortOrder === "asc" ? cmp : -cmp;
    }
    return String(a.product.name || "").localeCompare(String(b.product.name || ""), "es", { sensitivity: "base" });
  });

  if (computedRows.length === 0) {
    const emptyTr = document.createElement("tr");
    emptyTr.innerHTML = `<td colspan="6" class="text-center text-muted" style="padding: 24px;">No se encontraron productos que coincidan con los filtros seleccionados.</td>`;
    tbody.appendChild(emptyTr);
    return;
  }

  const frag = document.createDocumentFragment();

  computedRows.forEach(row => {
    const p = row.product;

    let totalSerialsTitle = "";
    if (p.category === "ME") {
      const serialsLines = [];
      row.breakdown.forEach(b => {
        if (b.serials.length > 0) {
          if (row.breakdown.length > 1) {
            serialsLines.push(`[${b.warehouse}] ${b.serials.join(", ")}`);
          } else {
            serialsLines.push(b.serials.join(", "));
          }
        }
      });
      if (serialsLines.length > 0) {
        totalSerialsTitle = ` title="Seriales:\n${escapeHtmlAttrValue(serialsLines.join("\n"))}" style="cursor: help;"`;
      } else {
        totalSerialsTitle = ` title="Sin seriales disponibles" style="cursor: help;"`;
      }
    }

    const formattedTotal = row.totalStock.toLocaleString("es-CO");
    const htmlTotal = `<span class="badge ${row.totalStock > 0 ? 'badge-primary' : 'badge-danger'} font-md stock-basic-total-badge"${totalSerialsTitle}>${formattedTotal}</span>`;

    let htmlStockBreakdown = "";
    if (row.breakdown.length === 0) {
      htmlStockBreakdown = `<span class="text-muted font-sm">0</span>`;
    } else {
      const lines = row.breakdown.map(b => {
        let wSerials = "";
        if (p.category === "ME") {
          const tip = b.serials.length > 0
            ? `Seriales: ${escapeHtmlAttrValue(b.serials.join(", "))}`
            : "Sin seriales disponibles";
          wSerials = ` title="${tip}" style="cursor: help;"`;
        }
        const qtyClass = b.qty > 0 ? "stock-basic-wh-qty-pos" : "stock-basic-wh-qty-zero";
        return `<div class="stock-basic-breakdown-row"><span class="stock-basic-wh-name">${b.warehouse}:</span> <strong class="${qtyClass}"${wSerials}>${b.qty.toLocaleString("es-CO")}</strong></div>`;
      });
      htmlStockBreakdown = `<div class="stock-basic-breakdown-list">${lines.join("")}</div>`;
    }

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${hasRenderablePhoto(p.photo) ? `<img src="${p.photo}" loading="lazy" decoding="async" class="stock-item-img" style="width:40px; height:40px; object-fit:cover; border-radius:4px;" alt="${escapeHtmlAttrValue(p.name)}">` : '<div style="width:40px; height:40px; background:#f1f5f9; border-radius:4px; display:flex; align-items:center; justify-content:center; color:#94a3b8;"><i data-lucide="image" style="width:20px; height:20px;"></i></div>'}</td>
      <td class="font-bold">${p.name}<br><small class="text-slate-500">${p.sku}</small></td>
      <td><span class="badge badge-secondary">${p.category}</span></td>
      <td>${row.bodegaLabel}</td>
      <td class="stock-basic-total-cell">${htmlTotal}</td>
      <td>${htmlStockBreakdown}</td>
    `;
    frag.appendChild(tr);
  });

  tbody.appendChild(frag);
  refreshIconsIn(tbody);
}

function applyStockBasicFilters() {
  const catEl = document.getElementById("stock-basic-filter-categories");
  const whEl = document.getElementById("stock-basic-filter-warehouses");
  const prodEl = document.getElementById("stock-basic-filter-products");
  const nameEl = document.getElementById("stock-basic-filter-product-name");

  activeStockBasicFilters.categories = catEl ? Array.from(catEl.selectedOptions).map(o => o.value) : [];
  activeStockBasicFilters.warehouses = whEl ? Array.from(whEl.selectedOptions).map(o => o.value) : [];
  activeStockBasicFilters.products = prodEl ? Array.from(prodEl.selectedOptions).map(o => o.value) : [];

  const norm = str => str ? str.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase() : "";
  activeStockBasicFilters.productName = norm(nameEl ? nameEl.value.trim() : "");

  renderStockBasicTable();
}

const stockBasicNameInput = document.getElementById("stock-basic-filter-product-name");
if (stockBasicNameInput) {
  stockBasicNameInput.addEventListener("input", applyStockBasicFilters);
  stockBasicNameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      applyStockBasicFilters();
    }
  });
}

const btnApplyStockBasic = document.getElementById("btn-apply-stock-basic-filters");
if (btnApplyStockBasic) {
  btnApplyStockBasic.addEventListener("click", applyStockBasicFilters);
}

const btnClearStockBasic = document.getElementById("btn-clear-stock-basic-filters");
if (btnClearStockBasic) {
  btnClearStockBasic.addEventListener("click", () => {
    ["stock-basic-filter-categories", "stock-basic-filter-warehouses", "stock-basic-filter-products"].forEach(selId => {
      const selEl = document.getElementById(selId);
      if (selEl) {
        Array.from(selEl.options).forEach(opt => { opt.selected = false; });
        selEl.selectedIndex = -1;
      }
    });
    updateStockBasicProductOptions();
    const nameInput = document.getElementById("stock-basic-filter-product-name");
    if (nameInput) nameInput.value = "";
    activeStockBasicFilters = { categories: [], warehouses: [], products: [], productName: "" };
    if (typeof syncAllCustomMultiSelects === "function") syncAllCustomMultiSelects();
    renderStockBasicTable();
  });
}


// ==========================================================================
// MÓDULO STOCK E INTELIGENCIA DE DATOS (PROYECCIONES)
// ==========================================================================
let activeStockFilters = { categories: [], warehouses: [], products: [] };

function updateStockGlobalProductOptions() {
  const catSelect = document.getElementById("stock-filter-categories");
  const prodSelect = document.getElementById("stock-filter-products");
  if (!catSelect || !prodSelect) return;
  const selectedCats = Array.from(catSelect.selectedOptions).map(o => o.value);
  const prevSelected = Array.from(prodSelect.selectedOptions).map(o => o.value);
  let filteredProds = State.products;
  if (selectedCats.length > 0) {
    filteredProds = State.products.filter(p => selectedCats.includes(p.category));
  }
  const sortedProds = [...filteredProds].sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  prodSelect.innerHTML = sortedProds.map(p => `<option value="${p.sku}">${p.name}</option>`).join("");
  Array.from(prodSelect.options).forEach(opt => {
    if (prevSelected.includes(opt.value)) opt.selected = true;
  });
  if (typeof syncCustomMultiSelect === "function") syncCustomMultiSelect(prodSelect);
}

function initStockFilters() {
  // Cargar select múltiple de bodegas
  const whSelect = document.getElementById("stock-filter-warehouses");
  const prevWh = Array.from(whSelect.selectedOptions).map(o => o.value);
  whSelect.innerHTML = State.warehouses.map(w => `<option value="${w}">${w}</option>`).join("");
  Array.from(whSelect.options).forEach(opt => {
    if (prevWh.includes(opt.value)) opt.selected = true;
  });

  const catSelect = document.getElementById("stock-filter-categories");
  if (catSelect) {
    catSelect.onchange = function() {
      updateStockGlobalProductOptions();
    };
  }

  // Cargar select múltiple de productos ordenados alfabéticamente
  updateStockGlobalProductOptions();

  // Asignar fechas por defecto: últimos 3 meses
  const todayStr = new Date().toISOString().split("T")[0];
  const dateThreeMonthsAgo = new Date();
  dateThreeMonthsAgo.setMonth(dateThreeMonthsAgo.getMonth() - 3);
  const startStr = dateThreeMonthsAgo.toISOString().split("T")[0];

  const startDateInput = document.getElementById("stock-filter-start-date");
  const endDateInput = document.getElementById("stock-filter-end-date");
  const calcThreeMonthsCheck = document.getElementById("stock-calc-three-months");

  startDateInput.value = startStr;
  endDateInput.value = todayStr;

  // Sincronizar el estado del checkbox con la habilitación de los campos de fecha
  startDateInput.disabled = calcThreeMonthsCheck.checked;
  endDateInput.disabled = calcThreeMonthsCheck.checked;

  calcThreeMonthsCheck.onchange = function() {
    const isThreeMonths = this.checked;
    startDateInput.disabled = isThreeMonths;
    endDateInput.disabled = isThreeMonths;
    if (isThreeMonths) {
      startDateInput.value = startStr;
      endDateInput.value = todayStr;
      renderStockProjectionsTable();
    }
  };

  if (typeof syncAllCustomMultiSelects === "function") syncAllCustomMultiSelects();
}

// Botones y búsqueda en tiempo real / Enter para filtros de Stock Global
function applyStockGlobalFilters() {
  const catEl = document.getElementById("stock-filter-categories");
  const whEl = document.getElementById("stock-filter-warehouses");
  const prodEl = document.getElementById("stock-filter-products");
  const nameEl = document.getElementById("stock-filter-product-name");

  const cats = catEl ? Array.from(catEl.selectedOptions).map(opt => opt.value) : [];
  const whs = whEl ? Array.from(whEl.selectedOptions).map(opt => opt.value) : [];
  const prods = prodEl ? Array.from(prodEl.selectedOptions).map(opt => opt.value) : [];

  const norm = str => str ? str.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase() : "";
  const productNameSearch = norm(nameEl ? nameEl.value.trim() : "");

  activeStockFilters = { categories: cats, warehouses: whs, products: prods, productName: productNameSearch };
  renderStockProjectionsTable();
}

const stockGlobalNameInput = document.getElementById("stock-filter-product-name");
if (stockGlobalNameInput) {
  stockGlobalNameInput.addEventListener("input", applyStockGlobalFilters);
  stockGlobalNameInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      applyStockGlobalFilters();
    }
  });
}

document.getElementById("btn-apply-stock-filters").onclick = applyStockGlobalFilters;

document.getElementById("btn-clear-stock-filters").onclick = function() {
  document.getElementById("stock-filter-categories").selectedIndex = -1;
  document.getElementById("stock-filter-warehouses").selectedIndex = -1;
  updateStockGlobalProductOptions();
  document.getElementById("stock-filter-products").selectedIndex = -1;
  const nameInput = document.getElementById("stock-filter-product-name");
  if (nameInput) nameInput.value = "";

  // Restablecer checkbox y fechas por defecto
  const calcThreeMonthsCheck = document.getElementById("stock-calc-three-months");
  calcThreeMonthsCheck.checked = true;

  const todayStr = new Date().toISOString().split("T")[0];
  const dateThreeMonthsAgo = new Date();
  dateThreeMonthsAgo.setMonth(dateThreeMonthsAgo.getMonth() - 3);
  const startStr = dateThreeMonthsAgo.toISOString().split("T")[0];

  const startDateInput = document.getElementById("stock-filter-start-date");
  const endDateInput = document.getElementById("stock-filter-end-date");
  startDateInput.value = startStr;
  endDateInput.value = todayStr;
  startDateInput.disabled = true;
  endDateInput.disabled = true;

  activeStockFilters = { categories: [], warehouses: [], products: [] };
  if (typeof syncAllCustomMultiSelects === "function") syncAllCustomMultiSelects();
  renderStockProjectionsTable();
};

// Algoritmo de Inteligencia de Datos: Proyecciones de compra
function renderStockProjectionsTable() {
  const tbody = document.querySelector("#table-stock-projections tbody");
  tbody.innerHTML = "";

  const stockData = getInventoryStock();
  const today = new Date();

  // Filtrar productos y ordenarlos alfabéticamente
  let productsToDisplay = [...State.products].sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  if (activeStockFilters.products.length > 0) {
    productsToDisplay = productsToDisplay.filter(p => activeStockFilters.products.includes(p.sku));
  }
  if (activeStockFilters.categories.length > 0) {
    productsToDisplay = productsToDisplay.filter(p => activeStockFilters.categories.includes(p.category));
  }
  if (activeStockFilters.productName) {
    const searchName = activeStockFilters.productName;
    const norm = str => str ? str.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase() : "";
    productsToDisplay = productsToDisplay.filter(p => norm(p.name).includes(searchName) || norm(p.sku).includes(searchName));
  }

  // Determinar si mostrar vista consolidada (sin filtro de bodega) o detallada por bodega
  const isConsolidated = activeStockFilters.warehouses.length === 0;
  let warehousesToList = State.warehouses;
  if (!isConsolidated) {
    warehousesToList = warehousesToList.filter(w => activeStockFilters.warehouses.includes(w));
  }

  // Actualizar encabezado para indicar modo
  const modeLabel = document.getElementById("stock-view-mode-label");
  if (modeLabel) {
    modeLabel.textContent = isConsolidated
      ? "Vista Consolidada (Total todas las bodegas)"
      : `Vista Detallada por Bodega (${warehousesToList.join(", ") || "Ninguna"})`;
  }

  // Pre-indexar ventas por SKU y Bodega en una sola pasada O(S) para máxima velocidad
  const startDateVal = document.getElementById("stock-filter-start-date").value;
  const endDateVal = document.getElementById("stock-filter-end-date").value;

  let daysInterval = 90;
  if (startDateVal && endDateVal) {
    const start = new Date(startDateVal);
    const end = new Date(endDateVal);
    if (end >= start) {
      const diffMs = end - start;
      const diffDays = Math.ceil(diffMs / (1000 * 60 * 60 * 24)) + 1;
      daysInterval = diffDays > 0 ? diffDays : 1;
    } else {
      daysInterval = 1;
    }
  }

  const salesBySkuTotal = Object.create(null);
  const salesBySkuWh = Object.create(null);
  State.salidas.forEach(doc => {
    if (!doc || !doc.items) return;
    if (startDateVal && doc.date < startDateVal) return;
    if (endDateVal && doc.date > endDateVal) return;
    const wh = doc.warehouse || "";
    doc.items.forEach(item => {
      const q = Number(item.qty) || 0;
      salesBySkuTotal[item.sku] = (salesBySkuTotal[item.sku] || 0) + q;
      if (!salesBySkuWh[item.sku]) salesBySkuWh[item.sku] = Object.create(null);
      salesBySkuWh[item.sku][wh] = (salesBySkuWh[item.sku][wh] || 0) + q;
    });
  });

  function calcSalesData(sku, warehouses) {
    let totalUnitsSold = 0;
    if (warehouses === null) {
      totalUnitsSold = salesBySkuTotal[sku] || 0;
    } else if (salesBySkuWh[sku]) {
      for (let i = 0; i < warehouses.length; i++) {
        totalUnitsSold += salesBySkuWh[sku][warehouses[i]] || 0;
      }
    }
    return { totalUnitsSold, daysInterval };
  }

  const frag = document.createDocumentFragment();

  function buildProjectionRow(p, stockQty, warehouseLabel, salesWarehouses) {
    const { totalUnitsSold, daysInterval } = calcSalesData(p.sku, salesWarehouses);
    const avgDailySales = totalUnitsSold / daysInterval;

    let stockOutText = "Sin Ventas";
    let limitBuyText = "-";
    let alertClass = "";
    let suggestQty = 0;

    if (avgDailySales > 0) {
      const daysRemaining = stockQty / avgDailySales;
      const stockOutDate = new Date();
      stockOutDate.setDate(today.getDate() + daysRemaining);

      const limitBuyDate = new Date(stockOutDate.getTime());
      limitBuyDate.setMonth(limitBuyDate.getMonth() - 2);

      stockOutText = `${Math.ceil(daysRemaining)} días (${stockOutDate.toISOString().split("T")[0]})`;
      limitBuyText = limitBuyDate.toISOString().split("T")[0];

      if (limitBuyDate < today) {
        alertClass = "text-danger text-bold";
        limitBuyText = `⚠️ EXPIRÓ (${limitBuyText})`;
      }

      suggestQty = Math.ceil(avgDailySales * 120);
    }

    const photoImg = hasRenderablePhoto(p.photo)
      ? `<img src="${p.photo}" loading="lazy" decoding="async" class="table-img-thumb" style="width: 35px; height: 35px; object-fit: cover; border-radius: 4px;">`
      : `<span class="text-muted font-sm">-</span>`;

    let serialsTitle = "";
    if (p.category === "ME") {
      let serialsList = [];
      const warehousesToCheck = salesWarehouses || State.warehouses;
      warehousesToCheck.forEach(w => {
        const avail = getAvailableSerials(p.sku, w);
        if (avail.length > 0) {
          if (!salesWarehouses && warehousesToCheck.length > 1) {
             serialsList.push(`[${w}] ` + avail.join(", "));
          } else {
             serialsList.push(avail.join(", "));
          }
        }
      });
      if (serialsList.length > 0) {
        serialsTitle = ` title="Seriales:\n${serialsList.join('\n')}" style="cursor: help;"`;
      } else {
        serialsTitle = ` title="Sin seriales disponibles" style="cursor: help;"`;
      }
    }

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${photoImg}</td>
      <td>
        <span class="text-bold">${p.sku}</span><br>
        <span class="text-muted font-sm">${p.name}</span>
      </td>
      <td><span class="badge badge-teal">${p.category}</span></td>
      <td>${warehouseLabel}</td>
      <td class="text-bold" ${serialsTitle}>${stockQty.toLocaleString()}</td>
      <td class="text-bold">${totalUnitsSold.toLocaleString()} uds</td>
      <td>${avgDailySales.toFixed(2)} uds/día</td>
      <td>${stockOutText}</td>
      <td class="${alertClass}">${limitBuyText}</td>
      <td><span class="badge badge-success">${suggestQty > 0 ? suggestQty + ' uds' : '-'}</span></td>
    `;
    frag.appendChild(tr);
  }

  productsToDisplay.forEach(p => {
    if (isConsolidated) {
      // Vista consolidada: una fila por producto con stock total de TODAS las bodegas
      const totalStock = State.warehouses.reduce((sum, w) => sum + (stockData[p.sku]?.[w] || 0), 0);
      const warehouseBreakdown = State.warehouses
        .filter(w => (stockData[p.sku]?.[w] || 0) > 0)
        .map(w => `${w}: ${stockData[p.sku][w]}`)
        .join(" | ");
      const label = warehouseBreakdown
        ? `<span class="badge badge-success">TOTAL</span><br><small class="text-muted">${warehouseBreakdown}</small>`
        : `<span class="badge badge-success">TOTAL</span>`;
      buildProjectionRow(p, totalStock, label, null);
    } else {
      // Vista detallada: una fila por bodega seleccionada
      warehousesToList.forEach(w => {
        const stockQty = stockData[p.sku]?.[w] || 0;
        buildProjectionRow(p, stockQty, w, [w]);
      });
    }
  });

  tbody.appendChild(frag);
}


// ==========================================================================
// MÓDULO DASHBOARD & REPORTES
// ==========================================================================
let activeDbFilters = { years: [], months: [], days: [], categories: [], warehouses: [], products: [] };
let salesChartInst = null;
let salesTrendChartInst = null;
let salesProductBarChartInst = null;
let stockChartInst = null;
let ingresosChartInst = null;
let sellersChartInst = null;

function initDashboardFilters() {
  // Extraer todos los años y días disponibles de las fechas de ingresos/salidas para el filtro
  const dates = new Set();
  State.ingresos.forEach(doc => dates.add(doc.date));
  State.salidas.forEach(doc => dates.add(doc.date));

  const years = new Set();
  const days = new Set();

  dates.forEach(dStr => {
    const parts = dStr.split("-");
    if (parts.length === 3) {
      years.add(parts[0]);
      days.add(parseInt(parts[2]));
    }
  });

  const selectYears = document.getElementById("db-filter-years");
  const prevYears = Array.from(selectYears.selectedOptions).map(o => o.value);
  selectYears.innerHTML = Array.from(years).sort().map(y => `<option value="${y}">${y}</option>`).join("");
  Array.from(selectYears.options).forEach(opt => { if (prevYears.includes(opt.value)) opt.selected = true; });

  const selectDays = document.getElementById("db-filter-days");
  const prevDays = Array.from(selectDays.selectedOptions).map(o => o.value);
  selectDays.innerHTML = Array.from(days).sort((a,b) => a-b).map(d => `<option value="${d}">${d}</option>`).join("");
  Array.from(selectDays.options).forEach(opt => { if (prevDays.includes(opt.value)) opt.selected = true; });

  const selectWh = document.getElementById("db-filter-warehouses");
  const prevWh = Array.from(selectWh.selectedOptions).map(o => o.value);
  selectWh.innerHTML = State.warehouses.map(w => `<option value="${w}">${w}</option>`).join("");
  Array.from(selectWh.options).forEach(opt => { if (prevWh.includes(opt.value)) opt.selected = true; });

  // Al cambiar categorías en el dashboard, actualizar y filtrar el listado de productos
  document.getElementById("db-filter-categories").onchange = function() {
    updateDashboardProductFilterOptions();
  };

  updateDashboardProductFilterOptions();
  if (typeof syncCustomMultiSelect === "function") {
    document.querySelectorAll("#module-dashboard select.custom-select-multi").forEach(sel => {
      syncCustomMultiSelect(sel);
    });
  }
}

function updateDashboardProductFilterOptions() {
  const categorySelect = document.getElementById("db-filter-categories");
  const selectedCategories = Array.from(categorySelect.selectedOptions).map(opt => opt.value);
  
  const productSelect = document.getElementById("db-filter-products");
  const previousSelected = Array.from(productSelect.selectedOptions).map(opt => opt.value);

  // Filtrar productos según las categorías seleccionadas
  let filteredProds = State.products;
  if (selectedCategories.length > 0) {
    filteredProds = State.products.filter(p => selectedCategories.includes(p.category));
  }

  // Ordenar alfabéticamente
  const sortedProds = [...filteredProds].sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));

  productSelect.innerHTML = sortedProds.map(p => `<option value="${p.sku}">${p.name}</option>`).join("");

  // Mantener las selecciones previas si aún existen en la lista filtrada
  Array.from(productSelect.options).forEach(opt => {
    if (previousSelected.includes(opt.value)) {
      opt.selected = true;
    }
  });
  if (typeof syncCustomMultiSelect === "function") syncCustomMultiSelect(productSelect);
}

// Botones Filtros Dashboard
document.getElementById("btn-apply-db-filters").onclick = function() {
  activeDbFilters.years = Array.from(document.getElementById("db-filter-years").selectedOptions).map(opt => opt.value);
  activeDbFilters.months = Array.from(document.getElementById("db-filter-months").selectedOptions).map(opt => parseInt(opt.value));
  activeDbFilters.days = Array.from(document.getElementById("db-filter-days").selectedOptions).map(opt => parseInt(opt.value));
  activeDbFilters.categories = Array.from(document.getElementById("db-filter-categories").selectedOptions).map(opt => opt.value);
  activeDbFilters.warehouses = Array.from(document.getElementById("db-filter-warehouses").selectedOptions).map(opt => opt.value);
  activeDbFilters.products = Array.from(document.getElementById("db-filter-products").selectedOptions).map(opt => opt.value);

  renderDashboardCharts();
};

document.getElementById("btn-clear-db-filters").onclick = function() {
  document.getElementById("db-filter-years").selectedIndex = -1;
  document.getElementById("db-filter-months").selectedIndex = -1;
  document.getElementById("db-filter-days").selectedIndex = -1;
  document.getElementById("db-filter-categories").selectedIndex = -1;
  document.getElementById("db-filter-warehouses").selectedIndex = -1;

  // Reestablecer listado a todos los productos y deseleccionar
  updateDashboardProductFilterOptions();
  document.getElementById("db-filter-products").selectedIndex = -1;

  activeDbFilters = { years: [], months: [], days: [], categories: [], warehouses: [], products: [] };
  if (typeof syncAllCustomMultiSelects === "function") syncAllCustomMultiSelects();
  renderDashboardCharts();
};

function filterDocuments(docList) {
  if (
    activeDbFilters.years.length === 0 &&
    activeDbFilters.months.length === 0 &&
    activeDbFilters.days.length === 0 &&
    activeDbFilters.warehouses.length === 0
  ) {
    return docList;
  }
  return docList.filter(doc => {
    const docDate = new Date(doc.date);
    const docYear = String(docDate.getFullYear());
    const docMonth = docDate.getMonth();
    const docDay = docDate.getDate() + 1; // 1-indexed date check correction

    if (activeDbFilters.years.length > 0 && !activeDbFilters.years.includes(docYear)) return false;
    if (activeDbFilters.months.length > 0 && !activeDbFilters.months.includes(docMonth)) return false;
    if (activeDbFilters.days.length > 0 && !activeDbFilters.days.includes(docDay)) return false;
    if (activeDbFilters.warehouses.length > 0 && !activeDbFilters.warehouses.includes(doc.warehouse)) return false;

    return true;
  });
}

function renderDashboardCharts() {
  const filteredSalidas = filterDocuments(State.salidas);
  const filteredIngresos = filterDocuments(State.ingresos);
  const stockData = getInventoryStock();

  // --- CHART 1: VENTAS/SALIDAS POR CATEGORÍA ---
  const catSales = { "T&M": 0, "ME": 0, "Accesorios ME": 0 };
  const catProductSales = { "T&M": {}, "ME": {}, "Accesorios ME": {} };
  
  filteredSalidas.forEach(doc => {
    if (doc.items) {
      doc.items.forEach(item => {
        const categoryMatch = activeDbFilters.categories.length === 0 || activeDbFilters.categories.includes(item.category);
        const productMatch = activeDbFilters.products.length === 0 || activeDbFilters.products.includes(item.sku);
        if (categoryMatch && productMatch) {
          catSales[item.category] = (catSales[item.category] || 0) + item.qty;
          if (!catProductSales[item.category]) catProductSales[item.category] = {};
          catProductSales[item.category][item.name] = (catProductSales[item.category][item.name] || 0) + item.qty;
        }
      });
    }
  });

  const ctxSales = document.getElementById("chart-sales-category").getContext("2d");
  if (salesChartInst) salesChartInst.destroy();
  salesChartInst = new Chart(ctxSales, {
    type: 'doughnut',
    data: {
      labels: Object.keys(catSales),
      datasets: [{
        label: 'Unidades Vendidas',
        data: Object.values(catSales),
        backgroundColor: ['#018C8C', '#f59e0b', '#38bdf8'],
        borderColor: 'transparent'
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { position: 'bottom', labels: { font: { family: 'Poppins' } } },
        tooltip: {
          callbacks: {
            afterBody: function(tooltipItems) {
              const category = tooltipItems[0].label;
              const prods = catProductSales[category];
              if (!prods) return [];
              const entries = Object.entries(prods).filter(e => e[1] > 0);
              entries.sort((a, b) => b[1] - a[1]);
              return entries.map(e => `- ${e[0]}: ${e[1]}`);
            }
          }
        }
      }
    }
  });

  // --- CHART: EVOLUCIÓN DE VENTAS (LINE) ---
  const daysInMonth = Array.from({length: 31}, (_, i) => i + 1);
  const salesByProductAndDay = {}; 
  const totalSalesByProduct = {}; 
  const productNames = {}; 

  filteredSalidas.forEach(doc => {
    if (!doc.date) return;
    const parts = doc.date.split("-");
    if (parts.length < 3) return;
    const docDay = parseInt(parts[2]);

    if (doc.items) {
      doc.items.forEach(item => {
        const categoryMatch = activeDbFilters.categories.length === 0 || activeDbFilters.categories.includes(item.category);
        const productMatch = activeDbFilters.products.length === 0 || activeDbFilters.products.includes(item.sku);
        if (categoryMatch && productMatch) {
          if (!salesByProductAndDay[item.sku]) {
            salesByProductAndDay[item.sku] = {};
            totalSalesByProduct[item.sku] = 0;
            productNames[item.sku] = item.name;
          }
          salesByProductAndDay[item.sku][docDay] = (salesByProductAndDay[item.sku][docDay] || 0) + item.qty;
          totalSalesByProduct[item.sku] += item.qty;
        }
      });
    }
  });

  const lineDatasets = [];
  const palette = ['#018C8C', '#f59e0b', '#38bdf8', '#ef4444', '#8b5cf6', '#10b981', '#ec4899', '#f97316'];
  let colorIndex = 0;

  for (const sku in salesByProductAndDay) {
    const dataPoints = daysInMonth.map(d => salesByProductAndDay[sku][d] || 0);
    lineDatasets.push({
      label: productNames[sku],
      data: dataPoints,
      borderColor: palette[colorIndex % palette.length],
      backgroundColor: palette[colorIndex % palette.length],
      tension: 0.1
    });
    colorIndex++;
  }

  const ctxLine = document.getElementById("chart-sales-trend-line").getContext("2d");
  if (salesTrendChartInst) salesTrendChartInst.destroy();
  salesTrendChartInst = new Chart(ctxLine, {
    type: 'line',
    data: {
      labels: daysInMonth.map(d => String(d)),
      datasets: lineDatasets
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { position: 'bottom', labels: { font: { family: 'Poppins' } } }
      },
      scales: {
        y: { beginAtZero: true, title: { display: true, text: 'Unidades' } },
        x: { title: { display: true, text: 'Días del Mes' } }
      }
    }
  });

  // --- CHART: BAR CHART (TOTAL UNIDADES POR PRODUCTO) ---
  const sortedProducts = Object.keys(totalSalesByProduct).sort((a, b) => totalSalesByProduct[b] - totalSalesByProduct[a]);
  const barLabels = sortedProducts.map(sku => productNames[sku]);
  const barData = sortedProducts.map(sku => totalSalesByProduct[sku]);

  const ctxBar = document.getElementById("chart-sales-product-bar").getContext("2d");
  if (salesProductBarChartInst) salesProductBarChartInst.destroy();
  salesProductBarChartInst = new Chart(ctxBar, {
    type: 'bar',
    data: {
      labels: barLabels,
      datasets: [{
        label: 'Unidades Totales',
        data: barData,
        backgroundColor: '#38bdf8',
        borderRadius: 4
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { display: false }
      },
      scales: {
        y: { beginAtZero: true, title: { display: true, text: 'Unidades' } }
      }
    }
  });

  // --- CHART 2: NIVEL DE STOCK POR BODEGA ---
  // Filtrar bodegas a graficar
  let whsToGraph = State.warehouses;
  if (activeDbFilters.warehouses.length > 0) {
    whsToGraph = whsToGraph.filter(w => activeDbFilters.warehouses.includes(w));
  }

  // Agrupado por categoría para gráfico de barras apiladas
  const datasetTM = [];
  const datasetME = [];
  const datasetAcc = [];

  whsToGraph.forEach(wh => {
    let tmQty = 0, meQty = 0, accQty = 0;
    State.products.forEach(p => {
      const categoryMatch = activeDbFilters.categories.length === 0 || activeDbFilters.categories.includes(p.category);
      const productMatch = activeDbFilters.products.length === 0 || activeDbFilters.products.includes(p.sku);
      if (categoryMatch && productMatch) {
        const qty = stockData[p.sku]?.[wh] || 0;
        if (p.category === "T&M") tmQty += qty;
        else if (p.category === "ME") meQty += qty;
        else if (p.category === "Accesorios ME") accQty += qty;
      }
    });
    datasetTM.push(tmQty);
    datasetME.push(meQty);
    datasetAcc.push(accQty);
  });

  const ctxStock = document.getElementById("chart-stock-warehouse").getContext("2d");
  if (stockChartInst) stockChartInst.destroy();
  stockChartInst = new Chart(ctxStock, {
    type: 'bar',
    data: {
      labels: whsToGraph,
      datasets: [
        { label: 'T&M', data: datasetTM, backgroundColor: '#018C8C' },
        { label: 'ME', data: datasetME, backgroundColor: '#f59e0b' },
        { label: 'Accesorios ME', data: datasetAcc, backgroundColor: '#38bdf8' }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      scales: {
        x: { stacked: true, grid: { display: false } },
        y: { stacked: true }
      },
      plugins: {
        legend: { position: 'bottom' }
      }
    }
  });

  // --- CHART 3: VOLUMEN DE INGRESOS POR BODEGA ---
  const whIngresos = {};
  whsToGraph.forEach(w => whIngresos[w] = 0);

  State.ingresos.forEach(doc => {
    if (activeDbFilters.years.length > 0 && !activeDbFilters.years.includes(doc.date.split("-")[0])) return;
    // Month is 0-indexed in JS dates, but our split("-")[1] is 1-12
    const docMonth = parseInt(doc.date.split("-")[1]) - 1;
    if (activeDbFilters.months.length > 0 && !activeDbFilters.months.includes(docMonth.toString())) return;
    if (activeDbFilters.days.length > 0 && !activeDbFilters.days.includes(parseInt(doc.date.split("-")[2]).toString())) return;
    if (activeDbFilters.warehouses.length > 0 && !activeDbFilters.warehouses.includes(doc.warehouse)) return;

    if (doc.items && doc.condition !== "Dañado") {
      doc.items.forEach(item => {
        const p = State.products.find(prod => prod.sku === item.sku);
        const categoryMatch = !p || activeDbFilters.categories.length === 0 || activeDbFilters.categories.includes(p.category);
        const productMatch = activeDbFilters.products.length === 0 || activeDbFilters.products.includes(item.sku);
        if (categoryMatch && productMatch) {
          whIngresos[doc.warehouse] = (whIngresos[doc.warehouse] || 0) + item.qty;
        }
      });
    }
  });

  const ctxIngresos = document.getElementById("chart-ingresos-warehouse").getContext("2d");
  if (ingresosChartInst) ingresosChartInst.destroy();
  ingresosChartInst = new Chart(ctxIngresos, {
    type: 'bar',
    data: {
      labels: Object.keys(whIngresos),
      datasets: [{
        label: 'Unidades Ingresadas',
        data: Object.values(whIngresos),
        backgroundColor: '#10b981'
      }]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      plugins: {
        legend: { position: 'bottom', labels: { font: { family: 'Poppins' } } }
      }
    }
  });

  // --- CHART 4: KPI DE VENDEDORES ---
  // Unidades vendidas por cada vendedor en las salidas filtradas
  const sellerSales = {};
  State.sellers.forEach(s => sellerSales[s.name] = 0);

  filteredSalidas.forEach(doc => {
    if (doc.seller && sellerSales[doc.seller] !== undefined) {
      const docQty = doc.items ? doc.items.reduce((sum, item) => {
        const categoryMatch = activeDbFilters.categories.length === 0 || activeDbFilters.categories.includes(item.category);
        const productMatch = activeDbFilters.products.length === 0 || activeDbFilters.products.includes(item.sku);
        if (categoryMatch && productMatch) {
          return sum + item.qty;
        }
        return sum;
      }, 0) : 0;
      sellerSales[doc.seller] += docQty;
    }
  });

  const sellerLabels = State.sellers.map(s => s.name);
  const sellerUnits = State.sellers.map(s => sellerSales[s.name] || 0);
  const sellerGoals = State.sellers.map(s => s.goal);

  const ctxSellers = document.getElementById("chart-sellers-kpi").getContext("2d");
  if (sellersChartInst) sellersChartInst.destroy();
  
  // Ocultar datos de gráficos financieros o monetarios
  // El KPI de vendedores evalúa solo cantidades físicas (volumen)
  sellersChartInst = new Chart(ctxSellers, {
    type: 'bar',
    data: {
      labels: sellerLabels,
      datasets: [
        { label: 'Unidades Vendidas', data: sellerUnits, backgroundColor: '#018C8C' },
        { label: 'Meta Mensual (Uds)', data: sellerGoals, backgroundColor: '#cbd5e1' }
      ]
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      indexAxis: 'y', // Barra horizontal
      scales: {
        x: { grid: { display: false } }
      },
      plugins: {
        legend: { position: 'bottom' }
      }
    }
  });
}


// ==========================================================================
// MÓDULO IMPORTACIÓN / EXPORTACIÓN (TEMPLATES & SHEETS)
// ==========================================================================

// Descargar Plantilla Ingresos General
document.getElementById("btn-download-tpl-ingreso").onclick = function() {
  const data = [
    { "Fecha (AAAA-MM-DD)": "2026-06-16", "Bodega": "Bodega 1", "Condicion": "Nuevo", "Observaciones": "Ingreso marítimo", "SKU": "TM-001", "Cantidad": 100, "Seriales": "" },
    { "Fecha (AAAA-MM-DD)": "2026-06-16", "Bodega": "Bodega 1", "Condicion": "Nuevo", "Observaciones": "Ingreso marítimo", "SKU": "ME-001", "Cantidad": 2, "Seriales": "SER001, SER002" }
  ];
  const ws = XLSX.utils.json_to_sheet(data);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Plantilla_Ingresos");
  XLSX.writeFile(wb, "plantilla_carga_ingresos.xlsx");
};

// Descargar Plantilla Salidas General
document.getElementById("btn-download-tpl-salida").onclick = function() {
  const data = [
    { "Fecha (AAAA-MM-DD)": "2026-06-16", "Bodega": "Bodega 1", "Punto_de_Venta": "Local", "SKU": "TM-001", "Cantidad": 10, "Valor_Venta": 45000, "Cliente": "", "Transportadora": "", "Valor_Envio": "", "Vendedor": "", "Canal_Ventas": "", "Seriales": "" },
    { "Fecha (AAAA-MM-DD)": "2026-06-16", "Bodega": "Bodega 1", "Punto_de_Venta": "Mercado Libre Flex", "SKU": "ME-001", "Cantidad": 2, "Valor_Venta": 850000, "Cliente": "Sofía Pérez", "Transportadora": "Coordinadora", "Valor_Envio": 12000, "Vendedor": "Andrea Gómez", "Canal_Ventas": "WhatsApp", "Seriales": "SER001, SER002" }
  ];
  const ws = XLSX.utils.json_to_sheet(data);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Plantilla_Salidas");
  XLSX.writeFile(wb, "plantilla_carga_salidas.xlsx");
};

// Carga masiva General (Ingresos / Salidas)
document.getElementById("form-import-general-xls").addEventListener("submit", (e) => {
  e.preventDefault();
  const type = document.getElementById("import-general-type").value;
  const fileInput = document.getElementById("file-import-general");
  const file = fileInput.files[0];

  if (!file) {
    showCustomAlert("Seleccione un archivo.");
    return;
  }

  const importBtn = e.target.querySelector('button[type="submit"]');
  const origImportBtnHtml = importBtn ? importBtn.innerHTML : "";
  if (importBtn) importBtn.disabled = true;

  const reader = new FileReader();
  reader.onload = async function(evt) {
    try {
      const data = new Uint8Array(evt.target.result);
      const workbook = XLSX.read(data, { type: 'array' });
      const sheetName = workbook.SheetNames[0];
      const json = XLSX.utils.sheet_to_json(workbook.Sheets[sheetName]);

      let successCount = 0;

      if (type === "ingreso") {
        // Agrupar filas por fecha/bodega/observaciones/condición para meterlas en un solo documento de ingreso si coinciden
        const docs = {};
        let hasError = false;

        for (let i = 0; i < json.length; i++) {
          const row = json[i];
          const date = normalizeInventoryDate(row["Fecha (AAAA-MM-DD)"]) || getLocalTodayYMD();
          const wh = row["Bodega"] || "Bodega";
          const cond = row["Condicion"] || "Nuevo";
          const obs = row["Observaciones"] || "Importación XLS masiva";
          const sku = String(row["SKU"] || "").trim();
          const qty = parseInt(row["Cantidad"] || 0);

          const serialsStr = row["Seriales"] || "";
          let serialsList = [];
          if (serialsStr) {
            serialsList = String(serialsStr).split(/[\n,]+/).map(s => s.trim()).filter(s => s);
          }

          if (sku && qty > 0) {
            const p = State.products.find(prod => prod.sku === sku);
            if (p) {
              if (p.category === "ME" && serialsList.length !== qty) {
                showCustomAlert(`❌ Error en fila ${i + 2} (SKU ${sku}): La cantidad de ingresos es ${qty} pero se ingresaron ${serialsList.length} seriales.`);
                hasError = true;
                break;
              }
              const key = `${date}_${wh}_${cond}_${obs}`;
              if (!docs[key]) {
                docs[key] = { date, warehouse: wh, condition: cond, notes: obs, items: [] };
              }
              docs[key].items.push({ sku: p.sku, name: p.name, category: p.category, qty, serials: serialsList });
              successCount++;
            }
          }
        }

        if (hasError) return;

        Object.values(docs).forEach(doc => {
          const folioNum = getNextFolio(State.ingresos);
          doc.id = `ING-XLS-${folioNum}`;
          doc.createdAt = new Date().toISOString();
          State.ingresos.push(doc);
        });

        if (successCount > 0) {
          State.save();
          updateSummaryWidget();
          fileInput.value = "";
          showCustomAlert(`Importación masiva completada. ${successCount} registros de fila procesados.`);
        } else {
          showCustomAlert("No se encontraron registros de fila válidos.");
        }
      } else {
        // Salidas (transaccional y con consecutivo atómico SAL-XLS en servidor)
        const docs = {};
        let hasError = false;

        for (let i = 0; i < json.length; i++) {
          const row = json[i];
          const date = normalizeInventoryDate(row["Fecha (AAAA-MM-DD)"]) || getLocalTodayYMD();
          const wh = row["Bodega"] || "Bodega";
          const pve = row["Punto_de_Venta"] || "Local";
          const sku = String(row["SKU"] || "").trim();
          const qty = parseInt(row["Cantidad"] || 0);
          const price = parseFloat(row["Valor_Venta"] || 0);

          const client = row["Cliente"] || "";
          const carrier = row["Transportadora"] || "";
          const shippingCost = parseFloat(row["Valor_Envio"] || 0);
          const seller = row["Vendedor"] || "";
          const channel = row["Canal_Ventas"] || "";

          const serialsStr = row["Seriales"] || "";
          let serialsList = [];
          if (serialsStr) {
            serialsList = String(serialsStr).split(/[\n,]+/).map(s => s.trim()).filter(s => s);
          }

          if (sku && qty > 0) {
            const p = State.products.find(prod => prod.sku === sku);
            if (p) {
              if (p.category === "ME" && serialsList.length !== qty) {
                showCustomAlert(`❌ Error en fila ${i + 2} (SKU ${sku}): La cantidad de egresos es ${qty} pero se ingresaron ${serialsList.length} seriales.`);
                hasError = true;
                break;
              }
              if (p.category === "ME") {
                const availableSerials = getAvailableSerials(p.sku, wh);
                const missing = serialsList.filter(s => !availableSerials.includes(s));
                if (missing.length > 0) {
                  showCustomAlert(`❌ Error en fila ${i + 2} (SKU ${sku}): Los seriales (${missing.join(", ")}) no están disponibles en la bodega ${wh}.`);
                  hasError = true;
                  break;
                }
              }
              const key = `${date}_${wh}_${pve}_${client}_${carrier}`;
              if (!docs[key]) {
                docs[key] = {
                  date, warehouse: wh, pve, client, carrier, shippingCost, seller, channel,
                  items: [], ean: ""
                };
              }
              docs[key].items.push({ sku: p.sku, name: p.name, category: p.category, qty, price, serials: serialsList });
              successCount++;
            }
          }
        }

        if (hasError) return;

        const groupedSalidas = Object.values(docs);
        if (groupedSalidas.length === 0 || successCount === 0) {
          showCustomAlert("No se encontraron registros de fila válidos.");
          return;
        }

        _activeTransactionalWrites++;
        try {
          for (const doc of groupedSalidas) {
            doc.ean = doc.items.map(item => {
              if (item.category === "ME" && item.serials && item.serials.length > 0) {
                return item.serials.join(", ");
              }
              const p = State.products.find(prod => prod.sku === item.sku);
              return p ? p.barcode : "";
            }).join(", ");

            const idemKey = generateIdempotencyKey();
            const res = await fetch("/api/salidas/create-atomic", {
              method: "POST",
              credentials: "same-origin",
              headers: {
                "Content-Type": "application/json",
                "X-Idempotency-Key": idemKey
              },
              body: JSON.stringify({
                idempotency_key: idemKey,
                series: "SAL-XLS",
                salida: doc
              })
            });
            const resData = await res.json().catch(() => ({}));
            if (!res.ok) {
              showCustomAlert(resData.error || "Error en importación masiva de salidas.", "error");
              return;
            }
            upsertStateRecord("salidas", resData.salida, "id");
          }
        } finally {
          _activeTransactionalWrites = Math.max(0, _activeTransactionalWrites - 1);
        }

        updateSummaryWidget();
        fileInput.value = "";
        showCustomAlert(`Importación masiva completada. ${successCount} registros de fila procesados.`);
      }
    } finally {
      if (importBtn) {
        importBtn.disabled = false;
        importBtn.innerHTML = origImportBtnHtml;
      }
    }
  };
  reader.onerror = function() {
    if (importBtn) {
      importBtn.disabled = false;
      importBtn.innerHTML = origImportBtnHtml;
    }
  };
  reader.readAsArrayBuffer(file);
});

// EXPORTACIONES RESPETANDO FILTROS ACTIVOS
function getFilteredExportData(type) {
  const stockData = getInventoryStock();
  const data = [];

  if (type === "stock") {
    // Reporte de stock respetando filtros activos de stock
    let prods = State.products;
    if (activeStockFilters.products.length > 0) prods = prods.filter(p => activeStockFilters.products.includes(p.sku));
    if (activeStockFilters.categories.length > 0) prods = prods.filter(p => activeStockFilters.categories.includes(p.category));

    let whs = State.warehouses;
    if (activeStockFilters.warehouses.length > 0) whs = whs.filter(w => activeStockFilters.warehouses.includes(w));

    prods.forEach(p => {
      whs.forEach(w => {
        const qty = stockData[p.sku]?.[w] || 0;
        data.push({
          "SKU": p.sku,
          "Código de Barras": p.barcode,
          "Producto": p.name,
          "Categoría": p.category,
          "Bodega": w,
          "Stock Físico": qty
        });
      });
    });
  } else if (type === "me_serials") {
    const prods = State.products.filter(p => p.category === "ME");
    prods.forEach(p => {
      State.warehouses.forEach(w => {
        const qty = stockData[p.sku]?.[w] || 0;
        const serials = getAvailableSerials(p.sku, w);
        data.push({
          "SKU": p.sku,
          "Código de Barras": p.barcode,
          "Producto": p.name,
          "Bodega": w,
          "Stock Físico": qty,
          "Seriales Disponibles": serials.length > 0 ? serials.join(", ") : "Ninguno"
        });
      });
    });

  } else if (type === "history") {
    // Historial cruzando filtros del dashboard
    const filteredSalidas = filterDocuments(State.salidas);
    const filteredIngresos = filterDocuments(State.ingresos);

    filteredIngresos.forEach(doc => {
      doc.items.forEach(item => {
        const prod = State.products.find(p => p.sku === item.sku);
        data.push({
          "Folio": doc.id,
          "Fecha": doc.date,
          "Tipo": "Ingreso",
          "Bodega": doc.warehouse,
          "Categoría": prod ? prod.category : "",
          "SKU": item.sku,
          "Producto": item.name,
          "Cantidad": item.qty,
          "Valor Venta": "",
          "Punto de Venta": "",
          "# Venta / Orden No.": "",
          "Cliente": "",
          "Vendedor": "",
          "Detalle / Observaciones": doc.notes
        });
      });
    });

    filteredSalidas.forEach(doc => {
      doc.items.forEach(item => {
        const prod = State.products.find(p => p.sku === item.sku);
        data.push({
          "Folio": doc.id,
          "Fecha": doc.date,
          "Tipo": "Salida / Despacho",
          "Bodega": doc.warehouse,
          "Categoría": prod ? prod.category : "",
          "SKU": item.sku,
          "Producto": item.name,
          "Cantidad": item.qty,
          "Valor Venta": formatCurrency(item.price),
          "Punto de Venta": doc.pve,
          "# Venta / Orden No.": doc.ventaNum || "",
          "Cliente": doc.client,
          "Vendedor": doc.seller,
          "Detalle / Observaciones": doc.notes
        });
      });
    });

  } else if (type === "sellers") {
    // KPI de vendedores respetando fechas de dashboard
    const filteredSalidas = filterDocuments(State.salidas);
    const sellerSales = {};
    State.sellers.forEach(s => sellerSales[s.name] = 0);

    filteredSalidas.forEach(doc => {
      if (doc.seller && sellerSales[doc.seller] !== undefined) {
        const docQty = doc.items ? doc.items.reduce((sum, i) => sum + i.qty, 0) : 0;
        sellerSales[doc.seller] += docQty;
      }
    });

    State.sellers.forEach(s => {
      data.push({
        "Vendedor(a)": s.name,
        "Unidades Vendidas": sellerSales[s.name] || 0,
        "Meta de Rendimiento (Uds)": s.goal,
        "Cumplimiento Meta": `${((sellerSales[s.name] || 0) / s.goal * 100).toFixed(1)}%`,
        "Estado": s.active ? "Activo" : "Inactivo"
      });
    });
  } else if (type === "facturacion") {
    // Reporte del modulo facturacion
    const filteredFacturacion = filterDocuments(State.facturacion || []);

    filteredFacturacion.forEach(doc => {
      // Filtrar solo las facturas o todas? El usuario dice "reporte del modulo facturacion"
      // Asumimos que incluimos todas (Factura, Cotización, Pre-Factura) porque el filtro ya hace lo suyo,
      // pero el prompt dice "estos 2 botones unicamente aplican para Factura".
      // Los extraeremos igual. Si no existen en cotización, estarán vacíos.
      
      const obs = doc.observaciones || "";
      // Regex case insensitive porque se guarda en mayúsculas (.toUpperCase())
      const feMatch = obs.match(/APLICA PARA FACTURA ELECTRÓNICA:\s*(.*)/i);
      const facturaNum = feMatch ? feMatch[1].trim().split('\n')[0] : "";
      const retencion = obs.match(/CLIENTE EXIGE RETENCIÓN: SÍ/i) ? "Sí" : "No";

      if (doc.items && Array.isArray(doc.items)) {
        doc.items.forEach(item => {
          data.push({
            "Fecha": doc.date || "",
            "Factura de Venta No.": doc.id || "",
            "Nombre o razón social": doc.client || "",
            "Nit / CC": doc.nit || "",
            "Dirección": doc.direccion || "",
            "Departamento": doc.departamento || "",
            "Ciudad": doc.ciudad || "",
            "Teléfono": doc.telefono || "",
            "Correo electrónico": doc.correo || "",
            "Cant.": item.qty || 0,
            "Descripción": item.desc || "",
            "Valor unidad": formatCurrency(item.unitPrice || 0),
            "Valor DCTO": formatCurrency(item.discount || 0),
            "Valor total": formatCurrency(((item.qty || 0) * (item.unitPrice || 0)) - (item.discount || 0)),
            "Factura electrónica": facturaNum,
            "Retención (si/no)": retencion
          });
        });
      }
    });
  }

  return data;
}

// Descargar en XLS, CSV, XLSX
document.getElementById("btn-export-csv").onclick = function() {
  const type = document.getElementById("export-report-type").value;
  const data = getFilteredExportData(type);
  if (data.length === 0) {
    showCustomAlert("No hay datos filtrados disponibles para exportar.");
    return;
  }

  const ws = XLSX.utils.json_to_sheet(data);
  const csv = XLSX.utils.sheet_to_csv(ws);
  
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `reporte_inventario360_${type}_${Date.now()}.csv`;
  a.click();
};

document.getElementById("btn-export-xls").onclick = function() {
  const type = document.getElementById("export-report-type").value;
  const data = getFilteredExportData(type);
  if (data.length === 0) {
    showCustomAlert("No hay datos para exportar.");
    return;
  }

  const ws = XLSX.utils.json_to_sheet(data);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Reporte");
  
  // Guardar como XLS (97-2003)
  XLSX.writeFile(wb, `reporte_inventario360_${type}_${Date.now()}.xls`, { bookType: 'xls' });
};

document.getElementById("btn-export-xlsx").onclick = function() {
  const type = document.getElementById("export-report-type").value;
  const data = getFilteredExportData(type);
  if (data.length === 0) {
    showCustomAlert("No hay datos.");
    return;
  }

  const ws = XLSX.utils.json_to_sheet(data);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Reporte");
  
  // Guardar como XLSX
  XLSX.writeFile(wb, `reporte_inventario360_${type}_${Date.now()}.xlsx`, { bookType: 'xlsx' });
};


// ==========================================================================
// MÓDULO DOCUMENTOS CREADOS (HISTORIAL Y EDICIÓN/ELIMINACIÓN)
// ==========================================================================
let docsSortCol = 'fecha';
let docsSortOrder = 'desc';

window.toggleDocsSort = function(col) {
  if (docsSortCol === col) {
    docsSortOrder = docsSortOrder === 'asc' ? 'desc' : 'asc';
  } else {
    docsSortCol = col;
    docsSortOrder = 'asc';
  }
  
  // Update icons
  ['folio', 'fecha', 'tipo', 'producto'].forEach(c => {
    const iconEl = document.getElementById(`sort-icon-${c}`);
    if (iconEl) {
      if (c === docsSortCol) {
        iconEl.textContent = docsSortOrder === 'asc' ? '▲' : '▼';
      } else {
        iconEl.textContent = '';
      }
    }
  });

  renderDocumentsHistory();
};

let activeDocsPves = [];

function initDocsPveFilter() {
  const btn = document.getElementById("docs-pve-filter-btn");
  const menu = document.getElementById("docs-pve-filter-menu");
  const lbl = document.getElementById("docs-pve-filter-label");
  if (!btn || !menu) return;

  // Poblar el menú con todos los PVE del State
  let html = `<label style="display:flex; align-items:center; gap:8px; font-size:13px; margin-bottom:6px; cursor:pointer;"><input type="checkbox" id="docs-pve-all" checked> <b>Seleccionar Todos</b></label><hr style="margin: 6px 0;">`;
  
  State.pve.forEach(pv => {
    html += `<label style="display:flex; align-items:center; gap:8px; font-size:13px; margin-bottom:4px; cursor:pointer;">
               <input type="checkbox" class="docs-pve-check" value="${pv}" checked> ${pv}
             </label>`;
  });
  menu.innerHTML = html;

  // Toggle de la lista
  btn.onclick = (e) => {
    e.stopPropagation();
    menu.classList.toggle("hidden");
  };

  // Cerrar al hacer clic afuera
  document.addEventListener("click", (e) => {
    if (!menu.contains(e.target) && e.target !== btn && !btn.contains(e.target)) {
      menu.classList.add("hidden");
    }
  });

  const allCheck = document.getElementById("docs-pve-all");
  const checks = document.querySelectorAll(".docs-pve-check");

  function updateActivePves() {
    activeDocsPves = Array.from(checks).filter(c => c.checked).map(c => c.value);
    allCheck.checked = activeDocsPves.length === checks.length;
    
    if (activeDocsPves.length === checks.length) {
      lbl.textContent = "Todos los PVE";
    } else if (activeDocsPves.length === 0) {
      lbl.textContent = "Ninguno";
    } else if (activeDocsPves.length === 1) {
      lbl.textContent = activeDocsPves[0];
    } else {
      lbl.textContent = `${activeDocsPves.length} PVEs seleccionados`;
    }
    renderDocumentsHistory();
  }

  allCheck.onchange = (e) => {
    const isChecked = e.target.checked;
    checks.forEach(c => c.checked = isChecked);
    updateActivePves();
  };

  checks.forEach(c => c.onchange = updateActivePves);
  
  // Inicializar array global silenciosamente sin gatillar render múltiple
  activeDocsPves = State.pve.slice();
}

const _DOCS_STRUCTURED_CLIENT_RE = /^Nombre:\s*(.*?)\s*\|\s*(?:C[ée]dula|NIT(?:\s*\/\s*C\.?C\.?)?):\s*(.*?)\s*\|\s*(?:Contacto|Tel[ée]fono):\s*(.*)$/i;

function normalizeDocsSearchText(val) {
  return String(val ?? "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

function compactDocsCode(val) {
  return normalizeDocsSearchText(val).replace(/[\s.\-()+]/g, "");
}

function matchesDocsCodeField(fieldVal, queryNorm, queryCompact) {
  if (!queryNorm) return false;
  const fieldNorm = normalizeDocsSearchText(fieldVal);
  if (!fieldNorm) return false;
  if (fieldNorm.includes(queryNorm)) return true;
  if (!queryCompact) return false;
  const fieldCompact = compactDocsCode(fieldNorm);
  return Boolean(fieldCompact && fieldCompact.includes(queryCompact));
}

function matchesDocsTextField(fieldVal, queryNorm) {
  if (!queryNorm) return false;
  const fieldNorm = normalizeDocsSearchText(fieldVal);
  if (!fieldNorm) return false;
  if (fieldNorm.includes(queryNorm)) return true;
  const fieldWords = fieldNorm.replace(/[-_/]+/g, " ").replace(/\s+/g, " ").trim();
  const queryWords = queryNorm.replace(/[-_/]+/g, " ").replace(/\s+/g, " ").trim();
  return Boolean(queryWords && fieldWords && fieldWords.includes(queryWords));
}

function matchesDocsSerialField(serialVal, queryNorm) {
  if (!queryNorm) return false;
  const serialNorm = normalizeDocsSearchText(serialVal);
  if (!serialNorm) return false;
  return serialNorm.includes(queryNorm);
}

function buildProductCatalogBySkuMap(productsList) {
  const map = new Map();
  (productsList || []).forEach(p => {
    if (p && p.sku) {
      map.set(String(p.sku).trim().toUpperCase(), p);
    }
  });
  return map;
}

function buildDocsSerialLookupContext(stateObj, productBySku) {
  const salidaById = new Map();
  const salidasByFacturaId = new Map();
  const nonMeBarcodesSet = new Set();

  ((stateObj && stateObj.products) || []).forEach(p => {
    if (!p) return;
    const cat = String(p.category || "").trim().toUpperCase();
    const bc = normalizeDocsSearchText(p.barcode);
    if (bc && cat !== "ME") {
      nonMeBarcodesSet.add(bc);
    }
  });

  ((stateObj && stateObj.salidas) || []).forEach(sal => {
    if (!sal || typeof sal !== "object") return;
    const salId = String(sal.id || "").trim();
    if (salId) {
      salidaById.set(salId.toUpperCase(), sal);
    }
    const facId = String(sal.facturaId || "").trim();
    if (facId) {
      const key = facId.toUpperCase();
      if (!salidasByFacturaId.has(key)) {
        salidasByFacturaId.set(key, []);
      }
      salidasByFacturaId.get(key).push(sal);
    }
  });

  return {
    productBySku: productBySku || new Map(),
    salidaById,
    salidasByFacturaId,
    nonMeBarcodesSet
  };
}

function extractItemsSerialsList(itemsArray, pushSerialFn) {
  if (!Array.isArray(itemsArray)) return 0;
  let added = 0;
  itemsArray.forEach(item => {
    if (!item || typeof item !== "object") return;
    if (item.rowType === "shipping") return;
    if (typeof inferFacturaItemRowType === "function" && inferFacturaItemRowType(item) === "shipping") {
      return;
    }
    if (Array.isArray(item.serials)) {
      item.serials.forEach(s => {
        if (pushSerialFn(s)) added++;
      });
    } else if (typeof item.serials === "string" && item.serials.trim()) {
      item.serials.split(/[\n,;]+/).forEach(s => {
        if (pushSerialFn(s)) added++;
      });
    }
    if (item.serial !== undefined && item.serial !== null && String(item.serial).trim()) {
      if (pushSerialFn(item.serial)) added++;
    }
  });
  return added;
}

const _DOCS_OBS_SERIALS_LINE_RE = /SERIAL(?:ES)?(?:\s*\/\s*EAN)?\s*:\s*([^\r\n]+)/gi;

function getDocumentAssociatedSerials(doc, serialLookupCtx = null) {
  if (!doc || typeof doc !== "object") return [];
  const ctx = serialLookupCtx || {
    productBySku: new Map(),
    salidaById: new Map(),
    salidasByFacturaId: new Map(),
    nonMeBarcodesSet: new Set()
  };
  const seen = new Set();
  const serials = [];
  const pushSerial = (rawVal) => {
    const clean = String(rawVal ?? "").trim();
    if (!clean) return false;
    const normKey = clean.toLowerCase();
    if (seen.has(normKey)) return false;
    seen.add(normKey);
    serials.push(clean);
    return true;
  };

  const isFacturaDoc = doc.docType === "Facturación" || doc.docType === "Facturacion";

  if (isFacturaDoc) {
    const linkedSalidas = [];
    const refSalId = String(doc.salidaId || doc.salida_ref_id || "").trim().toUpperCase();
    if (refSalId && ctx.salidaById && ctx.salidaById.has(refSalId)) {
      linkedSalidas.push(ctx.salidaById.get(refSalId));
    }
    const docIdUpper = String(doc.id || "").trim().toUpperCase();
    if (docIdUpper && ctx.salidasByFacturaId && ctx.salidasByFacturaId.has(docIdUpper)) {
      ctx.salidasByFacturaId.get(docIdUpper).forEach(s => {
        if (!linkedSalidas.includes(s)) linkedSalidas.push(s);
      });
    }

    linkedSalidas.forEach(linkedSal => {
      extractItemsSerialsList(linkedSal.items, pushSerial);
    });

    if (linkedSalidas.length === 0) {
      const directCount = extractItemsSerialsList(doc.items, pushSerial);
      if (directCount === 0) {
        const obsText = String(doc.observaciones || doc.notes || "");
        if (obsText) {
          _DOCS_OBS_SERIALS_LINE_RE.lastIndex = 0;
          let m;
          while ((m = _DOCS_OBS_SERIALS_LINE_RE.exec(obsText)) !== null) {
            String(m[1] || "").split(/[,;]+/).forEach(token => {
              const tClean = token.trim();
              const tNorm = normalizeDocsSearchText(tClean);
              if (tClean && !(ctx.nonMeBarcodesSet && ctx.nonMeBarcodesSet.has(tNorm))) {
                pushSerial(tClean);
              }
            });
          }
        }
      }
    }
  } else {
    const itemSerialsCount = extractItemsSerialsList(doc.items, pushSerial);

    if (doc.docType === "Salida" && itemSerialsCount === 0 && doc.ean && Array.isArray(doc.items)) {
      const hasMeItem = doc.items.some(it => {
        if (!it) return false;
        if (String(it.category || "").trim() === "ME") return true;
        const p = it.sku && ctx.productBySku ? ctx.productBySku.get(String(it.sku).trim().toUpperCase()) : null;
        return Boolean(p && String(p.category || "").trim() === "ME");
      });
      if (hasMeItem) {
        String(doc.ean).split(/[,;]+/).forEach(token => {
          const tClean = token.trim();
          const tNorm = normalizeDocsSearchText(tClean);
          if (tClean && !(ctx.nonMeBarcodesSet && ctx.nonMeBarcodesSet.has(tNorm))) {
            pushSerial(tClean);
          }
        });
      }
    }
  }

  if (doc.serial !== undefined && doc.serial !== null && String(doc.serial).trim()) {
    pushSerial(doc.serial);
  }

  if (doc.docType === "Reserva") {
    const refSalId = String(doc.salidaId || "").trim().toUpperCase();
    if (refSalId && ctx.salidaById && ctx.salidaById.has(refSalId)) {
      extractItemsSerialsList(ctx.salidaById.get(refSalId).items, pushSerial);
    }
    const shipSerialCandidate = String(doc.shipEan || "").trim();
    if (shipSerialCandidate) {
      const headerSku = String(doc.sku || "").trim().toUpperCase();
      const catProd = headerSku && ctx.productBySku ? ctx.productBySku.get(headerSku) : null;
      const shipNorm = normalizeDocsSearchText(shipSerialCandidate);
      if (catProd) {
        if (String(catProd.category || "").trim() === "ME") {
          pushSerial(shipSerialCandidate);
        }
      } else if (!(ctx.nonMeBarcodesSet && ctx.nonMeBarcodesSet.has(shipNorm))) {
        pushSerial(shipSerialCandidate);
      }
    }
  }

  return serials;
}

function getDocumentAssociatedProductNames(doc, productBySku) {
  if (!doc || typeof doc !== "object") return [];
  const names = [];
  const pushClean = (rawName, rawSkuToExclude = "") => {
    const clean = String(rawName || "").trim();
    if (!clean) return;
    if (rawSkuToExclude && clean.toUpperCase() === String(rawSkuToExclude).trim().toUpperCase()) {
      return;
    }
    names.push(clean);
  };

  // 1. Relación documento -> detalle/ítems -> producto (Ingresos, Salidas, Traslados, Facturación)
  if (Array.isArray(doc.items) && doc.items.length > 0) {
    const isFacturaDoc = doc.docType === "Facturación" || doc.docType === "Facturacion";
    doc.items.forEach(item => {
      if (!item || typeof item !== "object") return;
      if (item.rowType === "shipping") return;
      if (isFacturaDoc && typeof inferFacturaItemRowType === "function" && inferFacturaItemRowType(item) === "shipping") {
        return;
      }

      const itemSku = String(item.sku || "").trim();
      const catalogProd = itemSku ? productBySku.get(itemSku.toUpperCase()) : null;
      if (catalogProd && catalogProd.name) {
        pushClean(catalogProd.name);
      } else {
        pushClean(item.name || item.desc, itemSku);
      }
    });
  }

  // 2. Relación documento -> producto en cabecera (Reservas Enviadas y Rótulos ME)
  const headerSku = String(doc.sku || "").trim();
  if (headerSku) {
    const catalogProd = productBySku.get(headerSku.toUpperCase());
    if (catalogProd && catalogProd.name) {
      pushClean(catalogProd.name);
    } else if (doc.prodName) {
      pushClean(doc.prodName, headerSku);
    }
  } else if (doc.prodName) {
    pushClean(doc.prodName);
  }

  return names;
}

function documentMatchesProductQuery(doc, productQueryNorm, productBySku, serialLookupCtx = null) {
  if (!productQueryNorm) return true;
  const productNames = getDocumentAssociatedProductNames(doc, productBySku);
  const matchesProductName = productNames.some(pName => matchesDocsTextField(pName, productQueryNorm));
  if (matchesProductName) return true;

  const docSerials = getDocumentAssociatedSerials(doc, serialLookupCtx || { productBySku });
  return docSerials.some(serial => matchesDocsSerialField(serial, productQueryNorm));
}

function extractDocSearchIdentityFields(doc) {
  if (!doc || typeof doc !== "object") {
    return { folios: [], nitCcs: [], clients: [], phones: [] };
  }
  const folios = [doc.id].filter(Boolean);
  const nitCcs = [doc.nit, doc.idCard, doc.cc].filter(Boolean);
  const clients = [];
  const phones = [doc.telefono, doc.phone].filter(Boolean);

  if (doc.client) {
    const rawClient = String(doc.client).trim();
    const structuredMatch = rawClient.match(_DOCS_STRUCTURED_CLIENT_RE);
    if (structuredMatch) {
      if (structuredMatch[1] && structuredMatch[1].trim()) clients.push(structuredMatch[1].trim());
      if (structuredMatch[2] && structuredMatch[2].trim()) nitCcs.push(structuredMatch[2].trim());
      if (structuredMatch[3] && structuredMatch[3].trim()) phones.push(structuredMatch[3].trim());
    } else if (rawClient) {
      clients.push(rawClient);
    }
  }

  if (doc.name && String(doc.name).trim()) {
    clients.push(String(doc.name).trim());
  }

  return { folios, nitCcs, clients, phones };
}

function documentMatchesIdentityQuery(doc, queryNorm, queryCompact) {
  if (!queryNorm) return true;
  const { folios, nitCcs, clients, phones } = extractDocSearchIdentityFields(doc);
  return (
    folios.some(v => matchesDocsCodeField(v, queryNorm, queryCompact)) ||
    nitCcs.some(v => matchesDocsCodeField(v, queryNorm, queryCompact)) ||
    clients.some(v => matchesDocsTextField(v, queryNorm)) ||
    phones.some(v => matchesDocsCodeField(v, queryNorm, queryCompact))
  );
}

function renderDocumentsHistory() {
  if (_docsSearchDebounceTimer) {
    clearTimeout(_docsSearchDebounceTimer);
    _docsSearchDebounceTimer = null;
  }

  const tbody = document.querySelector("#table-docs-history tbody");
  if (!tbody) return;
  tbody.innerHTML = "";

  const typeFilterEl = document.getElementById("filter-docs-type");
  const typeFilter = typeFilterEl ? typeFilterEl.value : "Todos";
  const productBySku = buildProductCatalogBySkuMap(State.products);
  const serialLookupCtx = buildDocsSerialLookupContext(State, productBySku);

  // Consolidar todos los documentos en una sola lista sin duplicados (DISTINCT por docType + id)
  let allDocs = [];
  const seenDocKeys = new Set();
  const pushUniqueDoc = (docObj) => {
    if (!docObj || typeof docObj !== "object") return;
    const cleanId = String(docObj.id || "").trim();
    if (cleanId) {
      const uniqueKey = `${docObj.docType || ""}::${cleanId.toUpperCase()}`;
      if (seenDocKeys.has(uniqueKey)) return;
      seenDocKeys.add(uniqueKey);
    }
    allDocs.push(docObj);
  };

  if (typeFilter === "Todos" || typeFilter === "Ingreso") {
    (State.ingresos || []).forEach(d => d && pushUniqueDoc({ ...d, docType: "Ingreso" }));
  }
  if (typeFilter === "Todos" || typeFilter === "Salida") {
    (State.salidas || []).forEach(d => d && pushUniqueDoc({ ...d, docType: "Salida" }));
  }
  if (typeFilter === "Todos" || typeFilter === "Traslado") {
    (State.traslados || []).forEach(d => d && pushUniqueDoc({ ...d, docType: "Traslado" }));
  }
  if (typeFilter === "Todos" || typeFilter === "Reserva") {
    (State.reservas || []).forEach((d, idx) => {
      if (d && d.archived) {
        pushUniqueDoc({
          ...d,
          id: d.id || `RES-${String(idx + 1).padStart(4, "0")}`,
          docType: "Reserva",
          date: d.shipDate || d.date || ""
        });
      }
    });
  }
  if (typeFilter === "Todos" || typeFilter === "Rotulo") {
    (State.rotulos || []).forEach(d => d && pushUniqueDoc({ ...d, docType: "Rótulo" }));
  }
  if (typeFilter === "Todos" || typeFilter === "Facturación") {
    (State.facturacion || []).forEach(d => {
      if (!d) return;
      pushUniqueDoc({
        ...d,
        docType: "Facturación",
        subType: d.docType
      });
    });
  }

  // Aplicar filtro de PVE (AND con los demás filtros activos)
  const allPveCheck = document.getElementById("docs-pve-all");
  const isFilteringByPve = allPveCheck
    ? !allPveCheck.checked
    : (Array.isArray(State.pve) && State.pve.length > 0 && activeDocsPves.length > 0 && activeDocsPves.length !== State.pve.length);

  if (isFilteringByPve) {
    const activeNorm = new Set(activeDocsPves.map(p => p.trim().toLowerCase()));
    allDocs = allDocs.filter(doc => Boolean(doc.pve && activeNorm.has(doc.pve.trim().toLowerCase())));
  }

  // Aplicar filtros de búsqueda activa:
  // 1) "Nombre del producto o serial": (nombre ILIKE %q% OR serial ILIKE %q%) evaluado con EXISTS por documento (sin duplicar filas)
  // 2) "Folio, NIT / CC, Cliente o Teléfono": OR estricto entre esos 4 campos, agrupado con AND frente a los demás filtros
  const generalInputVal = document.getElementById("search-docs-input")?.value || "";
  const productInputVal = document.getElementById("search-docs-product")?.value || "";
  const generalSearchQ = normalizeDocsSearchText(generalInputVal);
  const generalSearchCompact = compactDocsCode(generalInputVal);
  const productSearchQ = normalizeDocsSearchText(productInputVal);

  if (generalSearchQ || productSearchQ) {
    allDocs = allDocs.filter(doc => {
      const matchesProductOrSerialFilter = !productSearchQ || documentMatchesProductQuery(doc, productSearchQ, productBySku, serialLookupCtx);
      const matchesIdentityFilter = !generalSearchQ || documentMatchesIdentityQuery(doc, generalSearchQ, generalSearchCompact);
      return matchesProductOrSerialFilter && matchesIdentityFilter;
    });
  }

  // Ordenar resultados filtrados según configuración
  allDocs.sort((a, b) => {
    let valA, valB;

    if (docsSortCol === 'fecha') {
      valA = new Date(a.date).getTime();
      valB = new Date(b.date).getTime();
      if (isNaN(valA)) valA = 0;
      if (isNaN(valB)) valB = 0;
    } else if (docsSortCol === 'folio') {
      valA = (a.id || "").toString().toLowerCase();
      valB = (b.id || "").toString().toLowerCase();
    } else if (docsSortCol === 'tipo') {
      valA = (a.docType || "").toString().toLowerCase();
      valB = (b.docType || "").toString().toLowerCase();
    } else if (docsSortCol === 'producto') {
      const getFirstProdName = (doc) => {
        const names = getDocumentAssociatedProductNames(doc, productBySku);
        return names.length > 0 ? names[0] : "";
      };
      valA = getFirstProdName(a).toLowerCase();
      valB = getFirstProdName(b).toLowerCase();
    }

    if (valA < valB) return docsSortOrder === 'asc' ? -1 : 1;
    if (valA > valB) return docsSortOrder === 'asc' ? 1 : -1;
    return 0;
  });

  if (allDocs.length === 0) {
    const emptyTr = document.createElement("tr");
    emptyTr.innerHTML = `<td colspan="8" class="text-center text-muted" style="padding: 24px;">No se encontraron documentos que coincidan con los filtros de búsqueda.</td>`;
    tbody.appendChild(emptyTr);
    return;
  }

  allDocs.forEach(doc => {
    const tr = document.createElement("tr");

    let badgeClass = "badge-teal";
    if (doc.docType === "Salida") badgeClass = "badge-warning";
    if (doc.docType === "Traslado") badgeClass = "badge-success";
    if (doc.docType === "Reserva") badgeClass = "badge-teal";
    if (doc.docType === "Rótulo") badgeClass = "badge-teal";

    const itemsCount = (doc.docType === "Reserva" || doc.docType === "Rótulo") ? 1 : (doc.items ? doc.items.length : 0);
    
    // Detalle descriptivo de cabecera
    let detailText = "";
    let costText = "-";

    if (doc.docType === "Ingreso") {
      detailText = `A Bodega: <span class="badge badge-teal">${doc.warehouse}</span> | Cond: ${doc.condition}<br><span class="text-muted font-sm">${doc.notes || 'Sin obs'}</span>`;
    } else if (doc.docType === "Salida") {
      detailText = `Punto Venta: <span class="badge badge-teal">${doc.pve}</span> | Cliente: ${doc.client || 'General'}<br><span class="text-muted font-sm">${doc.notes || 'Sin obs'}</span>`;
      
      // Calcular valor total salida
      if (doc.items) {
        const totalAmount = doc.items.reduce((sum, item) => sum + (item.qty * (item.price || 0)), 0);
        costText = formatCurrency(totalAmount);
      }
    } else if (doc.docType === "Reserva") {
      detailText = `Cliente: <strong>${doc.name}</strong> | EAN: ${doc.shipEan || '-'} | Factura: ${doc.shipInvoice || '-'}`;
      costText = formatCurrency(doc.amount);
    } else if (doc.docType === "Rótulo") {
      detailText = `Marca: <span class="badge badge-teal">${doc.labelType}</span> | Destinatario: <strong>${doc.name}</strong> | Ciudad: ${doc.city}<br><span class="text-muted font-sm">${doc.address}</span>`;
      costText = "-";
    } else if (doc.docType === "Facturación") {
      const docSubTipo = doc.subType || "Factura";
      detailText = `Tipo: <span class="badge badge-teal">${docSubTipo}</span> | Cliente: <strong>${doc.client}</strong><br><span class="text-muted font-sm">${doc.observaciones || doc.notes || 'Sin observaciones'}</span>`;
      costText = formatCurrency(doc.total);
    } else {
      detailText = `Origen: <strong>${doc.originWarehouse}</strong> ➔ Destino: <strong>${doc.destWarehouse}</strong>`;
    }

    // Botones de acción (solo Administrador puede editar/eliminar)
    let actionButtons = `
      <button class="btn btn-secondary btn-sm btn-view-doc" data-id="${doc.id}" data-type="${doc.docType}" title="Visualizar"><i data-lucide="eye"></i></button>
    `;

    if (State.activeUser && State.activeUser.role === "Administrador") {
      actionButtons = `
        <button class="btn btn-secondary btn-sm btn-view-doc" data-id="${doc.id}" data-type="${doc.docType}" title="Visualizar"><i data-lucide="eye"></i></button>
        <button class="btn btn-danger btn-sm btn-delete-doc" data-id="${doc.id}" data-type="${doc.docType}" title="Eliminar"><i data-lucide="trash"></i></button>
      `;

      if (doc.docType === "Ingreso" || doc.docType === "Salida") {
        actionButtons = `
          <button class="btn btn-secondary btn-sm btn-view-doc" data-id="${doc.id}" data-type="${doc.docType}" title="Visualizar"><i data-lucide="eye"></i></button>
          <button class="btn btn-secondary btn-sm btn-edit-ingreso-serials" data-id="${doc.id}" data-type="${doc.docType}" title="Editar"><i data-lucide="edit-2"></i></button>
          <button class="btn btn-danger btn-sm btn-delete-doc" data-id="${doc.id}" data-type="${doc.docType}" title="Eliminar"><i data-lucide="trash"></i></button>
        `;
      }

      if (doc.docType === "Traslado") {
        actionButtons = `
          <button class="btn btn-secondary btn-sm btn-view-doc" data-id="${doc.id}" data-type="${doc.docType}" title="Visualizar"><i data-lucide="eye"></i></button>
          <button class="btn btn-secondary btn-sm btn-edit-transfer-doc" data-id="${doc.id}" title="Editar"><i data-lucide="edit-2"></i></button>
          <button class="btn btn-danger btn-sm btn-delete-doc" data-id="${doc.id}" data-type="${doc.docType}" title="Eliminar"><i data-lucide="trash"></i></button>
        `;
      }

      if (doc.docType === "Facturación") {
        actionButtons = `
          <button class="btn btn-secondary btn-sm btn-view-doc" data-id="${doc.id}" data-type="${doc.docType}" title="Visualizar"><i data-lucide="eye"></i></button>
          <button class="btn btn-secondary btn-sm btn-edit-factura-doc" data-id="${doc.id}" title="Editar"><i data-lucide="edit-2"></i></button>
          <button class="btn btn-danger btn-sm btn-delete-doc" data-id="${doc.id}" data-type="${doc.docType}" title="Eliminar"><i data-lucide="trash"></i></button>
        `;
      }
    }

    let productText = "-";
    if (doc.docType === "Reserva") {
      const resProd = doc.sku ? productBySku.get(String(doc.sku).trim().toUpperCase()) : null;
      const resTitle = resProd && resProd.name ? ` title="${escapeHtmlAttrValue(resProd.name)}"` : "";
      productText = `<span class="badge badge-teal font-sm"${resTitle}>${doc.sku}</span>`;
    } else if (doc.docType === "Rótulo") {
      if (doc.sku || doc.prodName) {
        const rotProd = doc.sku ? productBySku.get(String(doc.sku).trim().toUpperCase()) : null;
        const fullRotName = (rotProd && rotProd.name) || doc.prodName || doc.sku;
        const rawRotBadge = doc.sku || fullRotName;
        const shortRotBadge = rawRotBadge.length > 15 ? rawRotBadge.substring(0, 15) + "..." : rawRotBadge;
        productText = `<span class="badge badge-secondary font-sm" title="${escapeHtmlAttrValue(fullRotName)}">${shortRotBadge}</span>`;
      } else {
        productText = '<span class="text-muted">-</span>';
      }
    } else if (doc.items && doc.items.length > 0) {
      const isFacturaDoc = doc.docType === "Facturación" || doc.docType === "Facturacion";
      const displayItems = isFacturaDoc
        ? doc.items.filter(it => !(typeof inferFacturaItemRowType === "function" && inferFacturaItemRowType(it) === "shipping") && it?.rowType !== "shipping")
        : doc.items;
      const seenBadges = new Set();
      const badgeEntries = [];
      displayItems.forEach(item => {
        if (!item) return;
        const rawLabel = String(item.sku || item.desc || item.name || "").trim();
        if (!rawLabel || seenBadges.has(rawLabel)) return;
        seenBadges.add(rawLabel);
        const catProd = item.sku ? productBySku.get(String(item.sku).trim().toUpperCase()) : null;
        const fullTitle = (catProd && catProd.name) || item.name || item.desc || rawLabel;
        const shortLabel = rawLabel.length > 15 ? rawLabel.substring(0, 15) + "..." : rawLabel;
        badgeEntries.push({ shortLabel, fullTitle });
      });
      if (badgeEntries.length > 0) {
        const renderBadge = b => `<span class="badge badge-secondary font-sm" style="margin: 2px;" title="${escapeHtmlAttrValue(b.fullTitle)}">${b.shortLabel}</span>`;
        if (badgeEntries.length <= 2) {
          productText = badgeEntries.map(renderBadge).join("");
        } else {
          productText = badgeEntries.slice(0, 2).map(renderBadge).join("") +
                        ` <span class="badge badge-secondary font-sm" style="margin: 2px; opacity: 0.8;">+${badgeEntries.length - 2}</span>`;
        }
      }
    }

    tr.innerHTML = `
      <td><span class="text-bold">${doc.id}</span></td>
      <td>${doc.date}</td>
      <td><span class="badge ${badgeClass}">${doc.docType}</span></td>
      <td>${productText}</td>
      <td>${detailText}</td>
      <td>${itemsCount} ítems</td>
      <td class="text-bold">${costText}</td>
      <td>
        <div class="btn-group-row">${actionButtons}</div>
      </td>
    `;
    tbody.appendChild(tr);
  });

  // Listeners
  document.querySelectorAll(".btn-view-doc").forEach(btn => {
    btn.onclick = async function() {
      const id = this.getAttribute("data-id");
      const type = this.getAttribute("data-type");
      openDocumentDetailModal(id, type);
    };
  });

  document.querySelectorAll(".btn-edit-factura-doc").forEach(btn => {
    btn.onclick = async function() {
      if (!State.activeUser || State.activeUser.role !== "Administrador") {
        showCustomAlert("Solo un usuario con rol Administrador puede modificar o eliminar este documento.", "error");
        return;
      }
      const id = this.getAttribute("data-id");
      const navItem = document.querySelector(".sidebar-nav .nav-item[data-target='module-facturacion']");
      if (navItem) navItem.click();
      window.loadFacturaIntoForm(id);
    };
  });

  document.querySelectorAll(".btn-edit-transfer-doc").forEach(btn => {
    btn.onclick = async function() {
      if (!State.activeUser || State.activeUser.role !== "Administrador") {
        showCustomAlert("No tiene permisos para editar documentos.");
        return;
      }
      const id = this.getAttribute("data-id");
      const doc = State.traslados.find(t => t.id === id);
      if (doc) {
        // Cargar en formulario de traslado
        document.getElementById("transfer-edit-id").value = doc.id;
        document.getElementById("transfer-date").value = doc.date;
        document.getElementById("transfer-origin-wh").value = doc.originWarehouse;
        document.getElementById("transfer-origin-wh").onchange();
        document.getElementById("transfer-dest-wh").value = doc.destWarehouse;
        document.getElementById("transfer-dest-wh").onchange();
        
        currentTransferItems = [...doc.items];
        renderTransferItemsTable();

        document.getElementById("transfer-form-title").textContent = `Editar Registro de Traslado: ${doc.id}`;
        document.getElementById("btn-save-transfer").innerHTML = `<i data-lucide="save"></i> Actualizar Traslado`;

        // Navegar a modulo traslado
        const navItem = document.querySelector(".sidebar-nav .nav-item[data-target='module-traslado']");
        if (navItem) navItem.click();
      }
    };
  });
  document.querySelectorAll(".btn-edit-ingreso-serials").forEach(btn => {
    btn.onclick = async function() {
      if (!State.activeUser || State.activeUser.role !== "Administrador") {
        showCustomAlert("No tiene permisos para editar documentos.");
        return;
      }
      const id = this.getAttribute("data-id");
      const type = this.getAttribute("data-type") || "Ingreso";
      openEditIngresoSerialsListModal(id, type);
    };
  });

  document.querySelectorAll(".btn-delete-doc").forEach(btn => {
    btn.onclick = async function() {
      if (!State.activeUser || State.activeUser.role !== "Administrador") {
        showCustomAlert("No tiene permisos para eliminar o anular documentos.");
        return;
      }
      const id = this.getAttribute("data-id");
      const type = this.getAttribute("data-type");

      const isReserva = type === "Reserva";
      const isRotulo = type === "Rótulo" || type === "Rotulo";
      let confirmMsg = `¿Está seguro de anular y eliminar el documento ${id}? Se revertirán los movimientos en el stock.`;
      if (isReserva) {
        confirmMsg = `¿Está seguro de eliminar el registro de reserva ${id}?`;
      } else if (isRotulo) {
        confirmMsg = `¿Está seguro de eliminar el registro del rótulo ${id}?`;
      } else if (type === "Facturación" || type === "Facturacion") {
        confirmMsg = `¿Está seguro de eliminar el documento de facturación ${id}?`;
      }

      if (await showCustomConfirm(confirmMsg)) {
        const directEndpointMap = {
          "Facturación": "facturacion",
          "Facturacion": "facturacion",
          "Salida": "salidas",
          "Ingreso": "ingresos",
          "Traslado": "traslados"
        };
        const directEndpoint = directEndpointMap[type];
        if (directEndpoint) {
          try {
            const delRes = await fetch(`/api/${directEndpoint}/${encodeURIComponent(id)}`, {
              method: "DELETE",
              credentials: "same-origin"
            });
            if (!delRes.ok) {
              const errJson = await delRes.json().catch(() => ({}));
              showCustomAlert(errJson.error || "No fue posible eliminar el documento en el servidor.", "error");
              return;
            }
            removeStateRecord(directEndpoint, id, "id");
          } catch (delErr) {
            console.error("Error eliminando documento:", delErr);
            showCustomAlert("Error de red al intentar eliminar el documento.", "error");
            return;
          }
        } else {
          if (type === "Reserva") {
            State.reservas = State.reservas.filter(d => d.id !== id);
          } else if (type === "Rótulo" || type === "Rotulo") {
            State.rotulos = State.rotulos.filter(d => d.id !== id);
          }
          invalidateInventoryCache();
          State.save();
        }
        updateSummaryWidget();
        renderDocumentsHistory();
        renderStockProjectionsTable();
        renderStockBasicTable();
      }
    };
  });
  refreshIconsIn(tbody);
}

// Buscar en historial con debounce fluido para evitar bloqueos al escribir rápido
let _docsSearchDebounceTimer = null;
function scheduleRenderDocumentsHistory() {
  if (_docsSearchDebounceTimer) clearTimeout(_docsSearchDebounceTimer);
  _docsSearchDebounceTimer = setTimeout(() => {
    _docsSearchDebounceTimer = null;
    renderDocumentsHistory();
  }, 110);
}

["search-docs-input", "search-docs-product"].forEach(inputId => {
  const inputEl = document.getElementById(inputId);
  if (!inputEl) return;
  inputEl.addEventListener("input", scheduleRenderDocumentsHistory);
  inputEl.addEventListener("change", renderDocumentsHistory);
  inputEl.addEventListener("search", renderDocumentsHistory);
  inputEl.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      renderDocumentsHistory();
    }
  });
});
document.getElementById("filter-docs-type").onchange = renderDocumentsHistory;

function openEditIngresoSerialsListModal(id, type = "Ingreso") {
  const isSalida = type === "Salida" || (id && String(id).startsWith("SAL-"));
  const doc = isSalida ? State.salidas.find(d => d.id === id) : State.ingresos.find(d => d.id === id);
  if (!doc) return;
  
  const titleEl = document.getElementById("modal-edit-doc-title");
  if (titleEl) {
    titleEl.textContent = `Editar ${isSalida ? "Salida" : "Ingreso"}: ${doc.id}`;
  }

  const tbody = document.getElementById("edit-ingreso-list-tbody");
  tbody.innerHTML = "";
  
  if (doc.items && doc.items.length > 0) {
    doc.items.forEach((item, index) => {
      const p = State.products.find(prod => prod.sku === item.sku);
      const prodName = item.name || (p ? p.name : "-");
      const prodCat = item.category || (p ? p.category : "-");
      const isMe = prodCat === "ME";

      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td><span class="text-bold">${item.sku}</span></td>
        <td>${prodName}</td>
        <td><span class="badge badge-teal">${prodCat}</span></td>
        <td>
          <input type="number" min="1" class="edit-doc-qty-input" data-index="${index}" value="${item.qty}" style="width: 90px; padding: 6px 8px; text-align: center; font-weight: 600;">
        </td>
        <td>
          ${isMe ? `<button type="button" class="btn btn-secondary btn-sm btn-edit-this-serial">Editar Seriales</button>` : `<span class="text-muted">-</span>`}
        </td>
      `;

      if (isMe && p) {
        tr.querySelector(".btn-edit-this-serial").onclick = function() {
          const qtyInput = tr.querySelector(".edit-doc-qty-input");
          const targetQty = parseInt(qtyInput.value, 10) || item.qty;
          if (targetQty <= 0) {
            showCustomAlert("Ingrese una cantidad válida mayor a 0.");
            return;
          }
          openAssignSerialsModal(p, targetQty, async function(newSerials) {
            const endpoint = isSalida ? "salidas" : "ingresos";
            const candidateDoc = cloneStateCollection(doc);
            candidateDoc.items[index].qty = targetQty;
            candidateDoc.items[index].serials = newSerials.map(s => String(s || "").trim()).filter(Boolean);
            if (isSalida) {
              candidateDoc.ean = candidateDoc.items.flatMap(i => i.serials || []).join(", ");
            }

            _activeTransactionalWrites++;
            try {
              const res = await fetch(`/api/${endpoint}/${encodeURIComponent(doc.id)}`, {
                method: "PUT",
                credentials: "same-origin",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ...candidateDoc, _isEdit: true })
              });
              const resJson = await res.json().catch(() => ({}));
              if (!res.ok) {
                showCustomAlert(resJson.error || "No se pudo actualizar el documento en el servidor.", "error");
                return;
              }
              item.qty = candidateDoc.items[index].qty;
              item.serials = [...candidateDoc.items[index].serials];
              if (isSalida) doc.ean = candidateDoc.ean;
              upsertStateRecord(endpoint, candidateDoc, "id");
              updateSummaryWidget();
              renderDocumentsHistory();
              renderStockProjectionsTable();
              renderStockBasicTable();
              renderDashboardCharts();
              showCustomAlert("Seriales y cantidad actualizados correctamente.");
            } catch (err) {
              console.error("Error actualizando seriales del documento:", err);
              showCustomAlert("Error de conexión al guardar los cambios.", "error");
            } finally {
              _activeTransactionalWrites = Math.max(0, _activeTransactionalWrites - 1);
            }
          }, item.serials || []);
        };
      }

      tbody.appendChild(tr);
    });
  } else {
    tbody.innerHTML = `<tr><td colspan="5" class="text-center text-muted">Este documento no contiene productos registrados.</td></tr>`;
  }

  const saveBtn = document.getElementById("btn-save-edit-doc-items");
  if (saveBtn) {
    saveBtn.onclick = async function() {
      const inputs = tbody.querySelectorAll(".edit-doc-qty-input");
      const newQtys = [];
      for (const inp of inputs) {
        const idx = parseInt(inp.getAttribute("data-index"), 10);
        const val = parseInt(inp.value, 10);
        if (isNaN(val) || val <= 0) {
          showCustomAlert("Todas las cantidades deben ser números mayores a 0.");
          return;
        }
        newQtys.push({ idx, val });
      }

      const candidateDoc = cloneStateCollection(doc);
      for (const { idx, val } of newQtys) {
        const targetItem = candidateDoc.items[idx];
        if (!targetItem) continue;
        const prod = State.products.find(pr => pr.sku === targetItem.sku);
        const isItemMe = (prod ? prod.category : targetItem.category) === "ME";
        const cleanSerials = Array.isArray(targetItem.serials)
          ? targetItem.serials.map(s => String(s || "").trim()).filter(Boolean)
          : [];
        if (isItemMe && cleanSerials.length !== val) {
          showCustomAlert(
            `El producto categoría ME "${targetItem.sku}" tiene ${cleanSerials.length} serial(es) asignados pero la cantidad ingresada es ${val}. ` +
            `Use el botón "Editar Seriales" para ajustar los seriales antes de guardar.`
          );
          return;
        }
        targetItem.qty = val;
        targetItem.serials = cleanSerials;
      }

      if (isSalida) {
        candidateDoc.ean = candidateDoc.items.flatMap(i => i.serials || []).join(", ");
      }

      const endpoint = isSalida ? "salidas" : "ingresos";
      _activeTransactionalWrites++;
      try {
        const res = await fetch(`/api/${endpoint}/${encodeURIComponent(doc.id)}`, {
          method: "PUT",
          credentials: "same-origin",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ ...candidateDoc, _isEdit: true })
        });
        const resJson = await res.json().catch(() => ({}));
        if (!res.ok) {
          showCustomAlert(resJson.error || "No se pudo actualizar el documento en el servidor.", "error");
          return;
        }
        upsertStateRecord(endpoint, candidateDoc, "id");
        updateSummaryWidget();
        renderDocumentsHistory();
        renderStockProjectionsTable();
        renderStockBasicTable();
        renderDashboardCharts();
        document.getElementById("modal-edit-ingreso-list").classList.add("hidden");
        showCustomAlert(`✅ Documento ${doc.id} actualizado. Los cambios ya se reflejan en el inventario del sistema.`);
      } catch (err) {
        console.error("Error actualizando documento:", err);
        showCustomAlert("Error de conexión al guardar los cambios del documento.", "error");
      } finally {
        _activeTransactionalWrites = Math.max(0, _activeTransactionalWrites - 1);
      }
    };
  }
  
  document.getElementById("modal-edit-ingreso-list").classList.remove("hidden");
  lucide.createIcons();
}

document.getElementById("btn-close-edit-ingreso-list").onclick = () => {
  document.getElementById("modal-edit-ingreso-list").classList.add("hidden");
};

// Detalle Modal
function openDocumentDetailModal(id, type) {
  const modal = document.getElementById("modal-container");
  const modalCard = modal ? modal.querySelector(".modal-card") : null;
  const modalTitle = document.getElementById("modal-title");
  const modalContent = document.getElementById("modal-content");
  const isFacturaDetail = type === "Facturación" || type === "Facturacion" || Boolean(type && type.toLowerCase().includes("factur"));
  if (modalCard) {
    modalCard.classList.toggle("modal-card-lg", isFacturaDetail);
  }

  modalTitle.textContent = `Detalles del Documento: ${id}`;
  modalContent.innerHTML = "";

  let doc = null;
  if (type === "Ingreso") {
    doc = State.ingresos.find(d => d.id === id);
  } else if (type === "Salida") {
    doc = State.salidas.find(d => d.id === id);
  } else if (type === "Reserva") {
    doc = State.reservas.find((d, idx) => d.id === id || `RES-${String(idx + 1).padStart(4, "0")}` === id);
  } else if (type === "Rótulo" || type === "Rotulo") {
    doc = State.rotulos.find(d => d.id === id);
  } else if (type === "Facturación" || type === "Facturacion" || (type && type.toLowerCase().includes("factur"))) {
    doc = State.facturacion.find(d => d.id === id);
  } else {
    doc = State.traslados.find(d => d.id === id);
  }

  if (!doc) {
    modalContent.innerHTML = "<p>No se encontró información del documento.</p>";
    modal.classList.remove("hidden");
    return;
  }

  if (type === "Facturación" || type === "Facturacion" || (type && type.toLowerCase().includes("factur"))) {
    const logoSrc = document.getElementById("print-logo")?.src || "logo.png";
    const subtotalCalc = doc.items ? doc.items.reduce((sum, i) => sum + (i.qty * i.unitPrice), 0) : doc.total;
    const totalDctoCalc = doc.items ? doc.items.reduce((sum, i) => sum + (i.qty * i.discount), 0) : 0;
    
    modalContent.innerHTML = `
      <div class="modal-invoice-shell">
        <!-- Top Actions Bar in modal -->
        <div style="display: flex; justify-content: flex-end; flex-wrap: wrap; margin-bottom: 16px; gap: 8px;">
          <button class="btn btn-primary" id="btn-re-export-pdf" style="display: flex; align-items: center; gap: 6px;">
            <i data-lucide="download"></i> Exportar PDF (A4)
          </button>
        </div>
        
        <!-- Printable area inside modal -->
        <div id="modal-invoice-print-area" class="modal-invoice-print-area">
          <!-- Cabecera -->
          <div class="modal-invoice-header">
            <div style="min-width: 0;">
              <h2 style="margin: 0 0 5px 0; font-size: 20px; font-weight: 300; word-break: break-word;">${doc.subType || doc.docType || 'Factura'} No. <span style="font-weight: bold; color: #0f766e;">${doc.id}</span></h2>
              <h4 style="margin: 0 0 5px 0; color: #0f766e; font-size: 13px;">TECNOLOGÍA Y MOVILIDAD SAS</h4>
              <div style="font-size: 11px; line-height: 1.4;">
                <div>NIT 901.818.992-1</div>
                <div>CEL: (57) 3247772247</div>
                <div>Calle 76 # 45A-11 Piso 4</div>
                <div>Itagüí - Colombia</div>
              </div>
            </div>
            <div style="text-align: right; flex-shrink: 0;">
              <img src="${logoSrc}" style="max-width: 130px; max-height: 76px; object-fit: contain;">
            </div>
          </div>
          
          <!-- Datos Cliente -->
          <div style="margin-bottom: 15px; font-size: 12px; line-height: 1.5;">
            <div style="display: flex; margin-bottom: 3px;">
              <div style="width: 80px; flex-shrink: 0; font-weight: bold;">Fecha:</div>
              <div style="text-transform: uppercase;">${doc.date}</div>
            </div>
            <div class="modal-invoice-pair-row">
              <div style="flex: 1; display: flex; min-width: 0;">
                <div style="width: 80px; flex-shrink: 0; font-weight: bold;">Nombre:</div>
                <div style="flex: 1; text-transform: uppercase; word-break: break-word;">${doc.client}</div>
              </div>
              <div style="flex: 1; display: flex; min-width: 0;">
                <div style="width: 80px; flex-shrink: 0; font-weight: bold;">Teléfono:</div>
                <div style="text-transform: uppercase;">${doc.telefono || '-'}</div>
              </div>
            </div>
            <div class="modal-invoice-pair-row">
              <div style="flex: 1; display: flex; min-width: 0;">
                <div style="width: 80px; flex-shrink: 0; font-weight: bold;">NIT / C.C.:</div>
                <div style="text-transform: uppercase;">${doc.nit || '-'}</div>
              </div>
              <div style="flex: 1; display: flex; min-width: 0;">
                <div style="width: 80px; flex-shrink: 0; font-weight: bold;">Ciudad:</div>
                <div style="text-transform: uppercase; word-break: break-word;">${doc.ciudad ? (doc.ciudad + ' - ' + (doc.departamento || '')).toUpperCase() : '-'}</div>
              </div>
            </div>
            <div style="display: flex; margin-bottom: 3px;">
              <div style="width: 80px; flex-shrink: 0; font-weight: bold;">Dirección:</div>
              <div style="flex: 1; text-transform: uppercase; word-break: break-word;">${doc.direccion || '-'}</div>
            </div>
            <div style="display: flex;">
              <div style="width: 80px; flex-shrink: 0; font-weight: bold;">Correo:</div>
              <div style="flex: 1; text-transform: uppercase; word-break: break-all;">${doc.correo || '-'}</div>
            </div>
          </div>
          
          <!-- Tabla de Items -->
          <div class="modal-invoice-table-wrap">
          <table class="modal-invoice-table">
            <thead>
              <tr style="background-color: #0f4c5c; color: white;">
                <th style="padding: 6px; border: 1px solid #7393a7; text-align: center; width: 10%;">Cant</th>
                <th style="padding: 6px; border: 1px solid #7393a7; text-align: left; width: 45%;">Descripción</th>
                <th style="padding: 6px; border: 1px solid #7393a7; text-align: right; width: 15%;">Val Unit</th>
                <th style="padding: 6px; border: 1px solid #7393a7; text-align: right; width: 15%;">Val Dcto</th>
                <th style="padding: 6px; border: 1px solid #7393a7; text-align: right; width: 15%;">Val Total</th>
              </tr>
            </thead>
            <tbody>
              ${doc.items ? doc.items.map(item => {
                const sub = item.qty * item.unitPrice;
                const dct = item.qty * item.discount;
                const tot = sub - dct;
                return `
                  <tr>
                    <td style="padding: 6px; border: 1px solid #7393a7; text-align: center;">${item.qty}</td>
                    <td style="padding: 6px; border: 1px solid #7393a7; text-transform: uppercase; word-break: break-word;">${item.desc}</td>
                    <td style="padding: 6px; border: 1px solid #7393a7; text-align: right;">$ ${Math.round(item.unitPrice || 0).toLocaleString("es-CO")}</td>
                    <td style="padding: 6px; border: 1px solid #7393a7; text-align: right;">$ ${Math.round(item.discount || 0).toLocaleString("es-CO")}</td>
                    <td style="padding: 6px; border: 1px solid #7393a7; text-align: right; font-weight: bold;">$ ${Math.round(tot || 0).toLocaleString("es-CO")}</td>
                  </tr>
                `;
              }).join("") : `<tr><td colspan="5" style="text-align: center; padding: 10px; color: #999;">Detalles de ítems no disponibles para este registro antiguo.</td></tr>`}
            </tbody>
          </table>
          </div>
          
          <!-- Totales y Observaciones -->
          <div class="modal-invoice-bottom">
            <div style="flex: 1; min-width: 0;">
              <div style="font-weight: bold; color: #0f766e; margin-bottom: 3px;">Observaciones</div>
              <div style="white-space: pre-wrap; text-transform: uppercase; color: #555; font-size: 10px; word-break: break-word;">${doc.observaciones || doc.notes || 'NINGUNA'}</div>
            </div>
            <div class="modal-invoice-totals">
              <table style="width: 100%; border-collapse: collapse;">
                <tr>
                  <td style="padding: 3px; text-align: right; font-weight: bold;">TOTAL</td>
                  <td style="padding: 3px; text-align: right; border: 1px solid #7393a7; background-color: #0f4c5c; color: white; width: 105px;">$ ${Math.round(subtotalCalc || 0).toLocaleString("es-CO")}</td>
                </tr>
                <tr>
                  <td style="padding: 3px; text-align: right; font-weight: bold;">Descuento</td>
                  <td style="padding: 3px; text-align: right; border: 1px solid #7393a7;">$ ${Math.round(totalDctoCalc || 0).toLocaleString("es-CO")}</td>
                </tr>
                <tr>
                  <td style="padding: 3px; text-align: right; font-weight: bold;">TOTAL A PAGAR</td>
                  <td style="padding: 3px; text-align: right; border: 1px solid #7393a7; background-color: #0f4c5c; color: white;">$ ${Math.round(doc.total || 0).toLocaleString("es-CO")}</td>
                </tr>
              </table>
            </div>
          </div>
          

        </div>
      </div>
    `;
    
    modalTitle.textContent = `Detalles del Documento: ${doc.id}`;
    modalContent.innerHTML = modalContent.innerHTML; // ensures DOM structure is set
    modal.classList.remove("hidden");
    lucide.createIcons();
    
    document.getElementById("btn-re-export-pdf").onclick = async function() {
      const btn = this;
      btn.disabled = true;
      btn.innerHTML = `<svg class="spin" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg> Generando PDF...`;
      
      const filename = `${doc.subType || doc.docType || 'Factura'}_${doc.id}_${doc.client}.pdf`;
      try {
        await exportFacturaVectorPDF(doc, filename);
      } catch (err) {
        console.error(err);
        showCustomAlert("Error al generar el PDF.", "error");
      } finally {
        btn.disabled = false;
        btn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg> Exportar PDF`;
      }
    };
    return;
  }

  // Generar cabecera detallada
  let headerHTML = "";
  if (type === "Ingreso") {
    headerHTML = `
      <div class="modal-detail-grid">
        <div class="modal-detail-item"><span class="label">Fecha</span><span class="value">${doc.date}</span></div>
        <div class="modal-detail-item"><span class="label">Bodega Destino</span><span class="value">${doc.warehouse}</span></div>
        <div class="modal-detail-item"><span class="label">Condición</span><span class="value">${doc.condition}</span></div>
        <div class="modal-detail-item"><span class="label">Observaciones</span><span class="value">${doc.notes || 'Ninguna'}</span></div>
      </div>
    `;
  } else if (type === "Salida") {
    headerHTML = `
      <div class="modal-detail-grid">
        <div class="modal-detail-item"><span class="label">Fecha</span><span class="value">${doc.date}</span></div>
        <div class="modal-detail-item"><span class="label">Bodega Origen</span><span class="value">${doc.warehouse}</span></div>
        <div class="modal-detail-item"><span class="label">Punto de Venta</span><span class="value">${doc.pve}</span></div>
        ${doc.ventaNum ? `<div class="modal-detail-item"><span class="label"># Venta / Orden No.</span><span class="value">${doc.ventaNum}</span></div>` : ''}
        <div class="modal-detail-item"><span class="label">Cliente</span><span class="value">${doc.client || 'Consumidor Final'}</span></div>
        <div class="modal-detail-item"><span class="label">Vendedor</span><span class="value">${doc.seller || '-'}</span></div>
        <div class="modal-detail-item"><span class="label">Canal</span><span class="value">${doc.channel || '-'}</span></div>
        <div class="modal-detail-item"><span class="label">Transportadora</span><span class="value">${doc.carrier || '-'}</span></div>
        <div class="modal-detail-item"><span class="label">Envío ($)</span><span class="value">${formatCurrency(doc.shippingCost)}</span></div>
        <div class="modal-detail-item"><span class="label">MasterShop</span><span class="value">${doc.mastershop || 'No'}</span></div>
        <div class="modal-detail-item"><span class="label">Factura Electrónica</span><span class="value">${doc.facturaElectronica || 'No'}</span></div>
        <div class="modal-detail-item" style="grid-column: span 2;"><span class="label">Observaciones</span><span class="value">${doc.notes || 'Ninguna'}</span></div>
      </div>
    `;
  } else if (type === "Reserva") {
    headerHTML = `
      <div class="modal-detail-grid">
        <div class="modal-detail-item"><span class="label">Fecha Reserva</span><span class="value">${doc.date || '-'}</span></div>
        <div class="modal-detail-item"><span class="label">Fecha Envío</span><span class="value">${doc.shipDate || '-'}</span></div>
        <div class="modal-detail-item"><span class="label">Cliente</span><span class="value">${doc.name || '-'}</span></div>
        <div class="modal-detail-item"><span class="label">Cédula</span><span class="value">${doc.idCard || '-'}</span></div>
        <div class="modal-detail-item"><span class="label">Teléfono</span><span class="value">${doc.phone || '-'}</span></div>
        <div class="modal-detail-item"><span class="label">EAN (Envío)</span><span class="value">${doc.shipEan || '-'}</span></div>
        <div class="modal-detail-item"><span class="label">Factura</span><span class="value">${doc.shipInvoice || '-'}</span></div>
        <div class="modal-detail-item"><span class="label">Valor Abonado</span><span class="value">${formatCurrency(doc.amount)}</span></div>
        <div class="modal-detail-item"><span class="label">Medio de Pago</span><span class="value">${doc.paymentMethod || '-'}</span></div>
      </div>
    `;
  } else if (type === "Rótulo" || type === "Rotulo") {
    headerHTML = `
      <div class="modal-detail-grid">
        <div class="modal-detail-item"><span class="label">Folio</span><span class="value">${doc.id}</span></div>
        <div class="modal-detail-item"><span class="label">Fecha Generación</span><span class="value">${doc.date}</span></div>
        <div class="modal-detail-item"><span class="label">Tipo de Rótulo</span><span class="value">Rótulo ${doc.labelType}</span></div>
        <div class="modal-detail-item"><span class="label">Nombre Destinatario</span><span class="value">${doc.name}</span></div>
        <div class="modal-detail-item"><span class="label">Cédula (C.C.)</span><span class="value">${doc.cc}</span></div>
        <div class="modal-detail-item"><span class="label">Celular</span><span class="value">${doc.phone}</span></div>
        <div class="modal-detail-item"><span class="label">Ciudad</span><span class="value">${doc.city}</span></div>
        <div class="modal-detail-item" style="grid-column: span 2;"><span class="label">Dirección</span><span class="value">${doc.address}</span></div>
      </div>
    `;
    
    if (doc.labelType === "ME") {
      headerHTML += `
      <div class="modal-detail-grid" style="margin-top: 12px; border-top: 1px solid var(--border-color); padding-top: 12px;">
        <div class="modal-detail-item"><span class="label">Producto</span><span class="value">${doc.sku} - ${doc.prodName}</span></div>
        <div class="modal-detail-item"><span class="label">Serial</span><span class="value">${doc.serial}</span></div>
        <div class="modal-detail-item"><span class="label">Transportadora</span><span class="value">${doc.carrier}</span></div>
      </div>
      `;
    }
    
    modalContent.innerHTML = headerHTML;
    modal.classList.remove("hidden");
    lucide.createIcons();
    return;
  } else if (type === "Facturación" || type === "Facturacion") {
    headerHTML = `
      <div class="modal-detail-grid">
        <div class="modal-detail-item"><span class="label">Fecha</span><span class="value">${doc.date}</span></div>
        <div class="modal-detail-item"><span class="label">Tipo Documento</span><span class="value">${doc.subType || doc.docType || '-'}</span></div>
        <div class="modal-detail-item"><span class="label">Consecutivo</span><span class="value">${doc.id}</span></div>
        <div class="modal-detail-item"><span class="label">Cliente</span><span class="value">${doc.client}</span></div>
        <div class="modal-detail-item"><span class="label">NIT / C.C.</span><span class="value">${doc.nit || '-'}</span></div>
        <div class="modal-detail-item"><span class="label">Dirección</span><span class="value">${doc.direccion || '-'}</span></div>
        <div class="modal-detail-item"><span class="label">Departamento</span><span class="value">${doc.departamento || '-'}</span></div>
        <div class="modal-detail-item"><span class="label">Ciudad</span><span class="value">${doc.ciudad || '-'}</span></div>
        <div class="modal-detail-item"><span class="label">Teléfono</span><span class="value">${doc.telefono || '-'}</span></div>
        <div class="modal-detail-item"><span class="label">Correo</span><span class="value">${doc.correo || '-'}</span></div>
        <div class="modal-detail-item" style="grid-column: span 2;"><span class="label">Observaciones</span><span class="value">${doc.observaciones || doc.notes || 'Ninguna'}</span></div>
      </div>
    `;
  } else {
    headerHTML = `
      <div class="modal-detail-grid">
        <div class="modal-detail-item"><span class="label">Fecha</span><span class="value">${doc.date}</span></div>
        <div class="modal-detail-item"><span class="label">Bodega Origen</span><span class="value">${doc.originWarehouse}</span></div>
        <div class="modal-detail-item"><span class="label">Bodega Destino</span><span class="value">${doc.destWarehouse}</span></div>
      </div>
    `;
  }

  // Generar tabla de items
  let tableRows = "";
  let totalAmount = 0;

  if (type === "Reserva") {
    const p = State.products.find(prod => prod.sku === doc.sku);
    const prodName = p ? p.name : "Producto no encontrado";
    tableRows = `
      <tr>
        <td>1</td>
        <td><span class="text-bold">${doc.sku}</span></td>
        <td>${prodName}</td>
        <td>1 uds</td>
        <td>${formatCurrency(doc.amount)}</td>
      </tr>
    `;
  } else if (type === "Facturación" || type === "Facturacion") {
    if (doc.items) {
      doc.items.forEach((item, index) => {
        const subtotal = item.qty * (item.unitPrice || 0);
        const discountTotal = item.qty * (item.discount || 0);
        const total = subtotal - discountTotal;
        tableRows += `
          <tr>
            <td>${index + 1}</td>
            <td>-</td>
            <td>${item.desc}</td>
            <td>${item.qty} uds</td>
            <td>
              Unitario: ${formatCurrency(item.unitPrice)}<br>
              Dcto: ${formatCurrency(item.discount)}<br>
              Subtotal: ${formatCurrency(subtotal)}<br>
              Total: ${formatCurrency(total)}
            </td>
          </tr>
        `;
      });
    }
  } else {
    doc.items.forEach((item, index) => {
      let rowVal = "-";
      if (type === "Salida") {
        const subtotal = item.qty * (item.price || 0);
        totalAmount += subtotal;
        rowVal = `${formatCurrency(item.price)} (Subtotal: ${formatCurrency(subtotal)})`;
      }
      let serialsHTML = "";
      if (item.serials && item.serials.length > 0) {
        serialsHTML = `<div style="font-size: 0.85rem; color: var(--text-muted); margin-top: 4px;"><strong>Seriales:</strong> ${item.serials.join(", ")}</div>`;
      }
      tableRows += `
        <tr>
          <td>${index + 1}</td>
          <td><span class="text-bold">${item.sku}</span></td>
          <td>${item.name}${serialsHTML}</td>
          <td>${item.qty} uds</td>
          <td>${rowVal}</td>
        </tr>
      `;
    });
  }

  let totalHTML = "";
  if (type === "Salida") {
    totalHTML = `
      <div class="text-right border-top pt-2 mt-2 text-bold">
        Total Despachado: ${formatCurrency(totalAmount)}
      </div>
    `;
  } else if (type === "Reserva") {
    totalHTML = `
      <div class="text-right border-top pt-2 mt-2 text-bold">
        Total Abonado: ${formatCurrency(doc.amount)}
      </div>
    `;
  } else if (type === "Facturación" || type === "Facturacion") {
    const subtotal = doc.items ? doc.items.reduce((sum, i) => sum + (i.qty * (i.unitPrice || 0)), 0) : 0;
    const totalDcto = doc.items ? doc.items.reduce((sum, i) => sum + (i.qty * (i.discount || 0)), 0) : 0;
    totalHTML = `
      <div class="text-right border-top pt-2 mt-2">
        <div>Subtotal: ${formatCurrency(subtotal)}</div>
        <div class="text-danger">Descuento: ${formatCurrency(totalDcto)}</div>
        <div class="text-bold" style="font-size: 1.1rem; margin-top: 4px;">Total a Pagar: ${formatCurrency(doc.total)}</div>
      </div>
    `;
  }

  let receiptHTML = "";
  if (type === "Reserva" && doc.receipt) {
    if (doc.receipt === "__LAZY_IMAGE__") {
      receiptHTML = `
        <div class="mt-3 text-center border-top pt-2" id="lazy-doc-img-container">
          <div style="font-weight: bold; margin-bottom: 8px; text-align: left;" class="label">Soporte de Abono:</div>
          <span class="text-muted font-sm">Cargando imagen...</span>
        </div>
      `;
      fetch(`/api/reservas/${encodeURIComponent(doc.id)}`).then(r => r.json()).then(fullDoc => {
        if (fullDoc && fullDoc.receipt) {
          doc.receipt = fullDoc.receipt;
          if (previousStateSnapshot && previousStateSnapshot.reservas) {
            const snapItem = previousStateSnapshot.reservas.find(x => x.id === doc.id);
            if (snapItem) snapItem.receipt = fullDoc.receipt;
          }
          const container = document.getElementById("lazy-doc-img-container");
          if (container) {
            container.innerHTML = `
              <div style="font-weight: bold; margin-bottom: 8px; text-align: left;" class="label">Soporte de Abono:</div>
              <img src="${doc.receipt}" alt="Soporte de abono" style="max-width: 100%; max-height: 250px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); object-fit: contain;">
            `;
          }
        }
      });
    } else {
      receiptHTML = `
        <div class="mt-3 text-center border-top pt-2">
          <div style="font-weight: bold; margin-bottom: 8px; text-align: left;" class="label">Soporte de Abono:</div>
          <img src="${doc.receipt}" alt="Soporte de abono" style="max-width: 100%; max-height: 250px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); object-fit: contain;">
        </div>
      `;
    }
  } else if (type === "Salida" && doc.carrierGuide) {
    if (doc.carrierGuide === "__LAZY_IMAGE__") {
      receiptHTML = `
        <div class="mt-3 text-center border-top pt-2" id="salida-carrier-guide-container">
          <div style="font-weight: bold; margin-bottom: 8px; text-align: left;" class="label">Guía Transportadora:</div>
          <span class="text-muted font-sm">Cargando soporte de envío...</span>
        </div>
      `;
      fetch(`/api/salidas/${encodeURIComponent(doc.id)}`).then(r => r.json()).then(fullDoc => {
        if (fullDoc && fullDoc.carrierGuide) {
          doc.carrierGuide = fullDoc.carrierGuide;
          if (fullDoc.carrierGuideName) doc.carrierGuideName = fullDoc.carrierGuideName;
          if (previousStateSnapshot && previousStateSnapshot.salidas) {
            const snapItem = previousStateSnapshot.salidas.find(x => x.id === doc.id);
            if (snapItem) {
              snapItem.carrierGuide = fullDoc.carrierGuide;
              if (fullDoc.carrierGuideName) snapItem.carrierGuideName = fullDoc.carrierGuideName;
            }
          }
          const container = document.getElementById("salida-carrier-guide-container");
          if (container) {
            populateSalidaCarrierGuideContainer(container, doc);
          }
        }
      }).catch(err => {
        console.error("Error cargando soporte de guía:", err);
        const container = document.getElementById("salida-carrier-guide-container");
        if (container) {
          container.innerHTML = `
            <div style="font-weight: bold; margin-bottom: 8px; text-align: left;" class="label">Guía Transportadora:</div>
            <span class="text-danger font-sm">No se pudo cargar el soporte adjunto.</span>
          `;
        }
      });
    } else {
      receiptHTML = `<div class="mt-3 text-center border-top pt-2" id="salida-carrier-guide-container"></div>`;
    }
  }

  modalContent.innerHTML = `
    ${headerHTML}
    <div class="table-responsive mt-3">
      <table class="table table-striped">
        <thead>
          <tr>
            <th>#</th>
            <th>SKU</th>
            <th>Producto</th>
            <th>Cantidad</th>
            <th>Valor Venta</th>
          </tr>
        </thead>
        <tbody>
          ${tableRows}
        </tbody>
      </table>
    </div>
    ${totalHTML}
    ${receiptHTML}
  `;

  if (type === "Salida" && doc.carrierGuide && doc.carrierGuide !== "__LAZY_IMAGE__") {
    const cgContainer = document.getElementById("salida-carrier-guide-container");
    if (cgContainer) {
      populateSalidaCarrierGuideContainer(cgContainer, doc);
    }
  }

  modal.classList.remove("hidden");
  lucide.createIcons();
}


// ==========================================================================
// MÓDULO PRODUCTOS RESERVADOS
// ==========================================================================
function initReservasModule() {
  const prodSelect = document.getElementById("reserva-product-select");
  const sortedProds = [...State.products].sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  prodSelect.innerHTML = `<option value="">Seleccione un producto...</option>` +
    sortedProds.map(p => `<option value="${p.sku}">${p.name}</option>`).join("");

  const amountInput = document.getElementById("reserva-amount");
  amountInput.value = "";
  // Remover y volver a adjuntar formato al input de abono
  const freshAmount = amountInput.cloneNode(true);
  amountInput.parentNode.replaceChild(freshAmount, amountInput);
  attachPriceInputFormat(freshAmount);

  const idInput = document.getElementById("reserva-id");
  idInput.value = "";
  const freshId = idInput.cloneNode(true);
  idInput.parentNode.replaceChild(freshId, idInput);
  attachIdCardInputFormat(freshId);

  const phoneInput = document.getElementById("reserva-phone");
  phoneInput.value = "";
  const freshPhone = phoneInput.cloneNode(true);
  phoneInput.parentNode.replaceChild(freshPhone, phoneInput);
  attachPhoneInputFormat(freshPhone);

  // Resetear y ocultar campos condicionales
  const condGroup = document.getElementById("group-reserva-conditional");
  const bankGroup = document.getElementById("group-reserva-bank");
  const otherGroup = document.getElementById("group-reserva-other-method");
  
  if (condGroup) condGroup.classList.add("hidden");
  if (bankGroup) bankGroup.classList.add("hidden");
  if (otherGroup) otherGroup.classList.add("hidden");

  const bankInput = document.getElementById("reserva-bank");
  if (bankInput) {
    bankInput.value = "";
    bankInput.required = false;
  }
  const otherInput = document.getElementById("reserva-other-method");
  if (otherInput) {
    otherInput.value = "";
    otherInput.required = false;
  }

  const methodInput = document.getElementById("reserva-payment-method");
  if (methodInput) {
    methodInput.value = "";
    const freshMethod = methodInput.cloneNode(true);
    methodInput.parentNode.replaceChild(freshMethod, methodInput);
    
    // Escuchar cambios para mostrar campos condicionales
    freshMethod.addEventListener("change", function() {
      const val = this.value;
      const cGroup = document.getElementById("group-reserva-conditional");
      const bGroup = document.getElementById("group-reserva-bank");
      const oGroup = document.getElementById("group-reserva-other-method");
      
      const bInput = document.getElementById("reserva-bank");
      const oInput = document.getElementById("reserva-other-method");
      
      if (val === "Transferencia") {
        if (cGroup) cGroup.classList.remove("hidden");
        if (bGroup) bGroup.classList.remove("hidden");
        if (oGroup) oGroup.classList.add("hidden");
        
        if (bInput) bInput.required = true;
        if (oInput) {
          oInput.required = false;
          oInput.value = "";
        }
      } else if (val === "Otro") {
        if (cGroup) cGroup.classList.remove("hidden");
        if (bGroup) bGroup.classList.add("hidden");
        if (oGroup) oGroup.classList.remove("hidden");
        
        if (bInput) {
          bInput.required = false;
          bInput.value = "";
        }
        if (oInput) oInput.required = true;
      } else {
        if (cGroup) cGroup.classList.add("hidden");
        if (bGroup) bGroup.classList.add("hidden");
        if (oGroup) oGroup.classList.add("hidden");
        
        if (bInput) {
          bInput.required = false;
          bInput.value = "";
        }
        if (oInput) {
          oInput.required = false;
          oInput.value = "";
        }
      }
    });
  }

  const fileInput = document.getElementById("reserva-receipt");
  if (fileInput) fileInput.value = "";

  renderReservasTable();
}

function renderReservasTable() {
  const tbody = document.querySelector("#table-reservas-active tbody");
  tbody.innerHTML = "";

  const activeReservas = State.reservas.filter(r => !r.archived);

  activeReservas.forEach((res, index) => {
    const tr = document.createElement("tr");
    
    // Obtener detalles del producto
    const p = State.products.find(prod => prod.sku === res.sku);
    const prodName = p ? `${p.sku} - ${p.name}` : res.sku;

    tr.innerHTML = `
      <td>${res.name}</td>
      <td>${res.idCard}</td>
      <td>${res.phone}</td>
      <td>${prodName}</td>
      <td class="text-bold">${formatCurrency(res.amount)}</td>
      <td>${res.paymentMethod || '-'}</td>
      <td>
        ${res.receipt ? `<button class="btn btn-secondary btn-sm btn-view-receipt" data-idx="${State.reservas.indexOf(res)}"><i data-lucide="image"></i> Ver Soporte</button>` : '-'}
      </td>
      <td>
        <div class="btn-group-row" style="display: flex; gap: 8px;">
          <button class="btn btn-primary btn-sm btn-ship-reserva" data-idx="${State.reservas.indexOf(res)}">
            <i data-lucide="check"></i> Pagada
          </button>
          <button class="btn btn-secondary btn-sm btn-abonar-reserva" data-idx="${State.reservas.indexOf(res)}">
            <i data-lucide="plus"></i> Abonar
          </button>
          <button class="btn btn-danger btn-sm btn-cancel-reserva" data-idx="${State.reservas.indexOf(res)}">
            <i data-lucide="x"></i> Cancelar
          </button>
        </div>
      </td>
    `;
    tbody.appendChild(tr);
  });

  // Listener para el botón "Pagada"
  document.querySelectorAll(".btn-ship-reserva").forEach(btn => {
    btn.onclick = async function() {
      const idx = this.getAttribute("data-idx");
      openReservaShipModal(idx);
    };
  });

  // Listener para el botón "Ver Soporte"
  document.querySelectorAll(".btn-view-receipt").forEach(btn => {
    btn.onclick = async function() {
      const idx = parseInt(this.getAttribute("data-idx"));
      viewReservaReceipt(idx);
    };
  });

  // Listener para el botón "Cancelar"
  document.querySelectorAll(".btn-cancel-reserva").forEach(btn => {
    btn.onclick = async function() {
      const idx = parseInt(this.getAttribute("data-idx"));
      openReservaCancelModal(idx);
    };
  });

  // Listener para el botón "Abonar"
  document.querySelectorAll(".btn-abonar-reserva").forEach(btn => {
    btn.onclick = async function() {
      const idx = parseInt(this.getAttribute("data-idx"));
      const res = State.reservas[idx];
      
      document.getElementById("abonar-reserva-idx").value = idx;
      document.getElementById("abonar-reserva-actual").value = `$ ${res.amount ? parseInt(res.amount, 10).toLocaleString('es-CO') : 0}`;
      document.getElementById("abonar-reserva-amount").value = "";
      document.getElementById("abonar-reserva-method").value = "";
      
      document.getElementById("modal-abonar-reserva").classList.remove("hidden");
    };
  });

  lucide.createIcons();
}

async function viewReservaReceipt(index) {
  const res = State.reservas[index];
  if (!res || !res.receipt) return;
  
  const modal = document.getElementById("modal-container");
  const title = document.getElementById("modal-title");
  const content = document.getElementById("modal-content");
  
  title.innerText = `Soporte de Pago - ${res.name}`;
  
  if (res.receipt === "__LAZY_IMAGE__" && res.id) {
    content.innerHTML = `<div class="text-center" style="padding: 20px;"><span class="text-muted">Cargando soporte...</span></div>`;
    modal.classList.remove("hidden");
    try {
      const r = await fetch(`/api/reservas/${encodeURIComponent(res.id)}`);
      const fullRes = await r.json();
      if (fullRes && fullRes.receipt) {
        res.receipt = fullRes.receipt;
        if (previousStateSnapshot && previousStateSnapshot.reservas) {
          const snapItem = previousStateSnapshot.reservas.find(x => x.id === res.id);
          if (snapItem) snapItem.receipt = fullRes.receipt;
        }
      }
    } catch (e) {
      console.error("Error cargando soporte de reserva:", e);
    }
  }

  content.innerHTML = `
    <div class="text-center" style="padding: 10px;">
      <img src="${res.receipt}" alt="Soporte de reserva" style="max-width: 100%; max-height: 60vh; border-radius: var(--radius-sm); border: 1px solid var(--border-color); object-fit: contain;">
    </div>
  `;
  
  modal.classList.remove("hidden");
  
  // Close handler
  document.getElementById("btn-close-modal").onclick = function() {
    modal.classList.add("hidden");
  };
}

function openReservaCancelModal(index) {
  const modal = document.getElementById("modal-reserva-cancel");
  document.getElementById("reserva-cancel-idx").value = index;
  
  const today = getLocalTodayYMD();
  document.getElementById("reserva-cancel-date").value = today;
  document.getElementById("reserva-cancel-reason").value = "";
  document.getElementById("reserva-cancel-refund").value = "";

  modal.classList.remove("hidden");
  lucide.createIcons();
}

let _isSubmittingReservaShip = false;
let _currentReservaShipIdempotencyKey = null;

function openReservaShipModal(index) {
  _currentReservaShipIdempotencyKey = generateIdempotencyKey();
  const modal = document.getElementById("modal-reserva-ship");
  document.getElementById("reserva-ship-idx").value = index;
  
  // Set default date to today
  const today = getLocalTodayYMD();
  document.getElementById("reserva-ship-date").value = today;
  document.getElementById("reserva-ship-invoice").value = "";
  document.getElementById("reserva-ship-pay-method").value = "";
  document.getElementById("reserva-ship-pay-amount").value = "";

  const res = State.reservas[index];
  const p = State.products.find(prod => prod.sku === res?.sku);
  const isMe = p && p.category === "ME";

  const labelEl = document.querySelector("label[for='reserva-ship-ean']");
  if (labelEl) {
    labelEl.textContent = isMe ? "Serial Único" : "Bodega de Origen (Deducir Stock)";
  }

  const serialSelect = document.getElementById("reserva-ship-ean");
  serialSelect.innerHTML = isMe ? '<option value="">Seleccione el serial...</option>' : '<option value="">Seleccione bodega...</option>';
  
  if (res && res.sku) {
    if (isMe) {
      let allSerials = [];
      State.warehouses.forEach(w => {
        allSerials = allSerials.concat(getAvailableSerials(res.sku, w));
      });
      allSerials = [...new Set(allSerials)];
      allSerials.forEach(s => {
        const opt = document.createElement("option");
        opt.value = s;
        opt.textContent = s;
        serialSelect.appendChild(opt);
      });
    } else {
      const stockData = getInventoryStock();
      State.warehouses.forEach(w => {
        const qty = stockData[res.sku]?.[w] || 0;
        if (qty > 0) {
          const opt = document.createElement("option");
          opt.value = w;
          opt.textContent = `${w} (Stock: ${qty} uds)`;
          serialSelect.appendChild(opt);
        }
      });
    }
  }

  modal.classList.remove("hidden");
  lucide.createIcons();
}

// Inicializar una vez los eventos del formulario y del modal de Reservas
(function registerReservasEvents() {
  attachPriceInputFormat(document.getElementById("reserva-amount"));
  attachPriceInputFormat(document.getElementById("reserva-ship-pay-amount"));

  // Modal Abonar Reserva Logic
  const abonarReservaBtnClose = document.getElementById("btn-close-abonar-reserva");
  if (abonarReservaBtnClose) {
    abonarReservaBtnClose.addEventListener("click", () => {
      document.getElementById("modal-abonar-reserva").classList.add("hidden");
    });
  }

  const abonarAmountInput = document.getElementById("abonar-reserva-amount");
  if (abonarAmountInput) {
    attachPriceInputFormat(abonarAmountInput);
  }

  const abonarForm = document.getElementById("form-abonar-reserva");
  if (abonarForm) {
    abonarForm.addEventListener("submit", function(e) {
      e.preventDefault();
      const idx = parseInt(document.getElementById("abonar-reserva-idx").value);
      const amountStr = document.getElementById("abonar-reserva-amount").value.replace(/\D/g, "");
      const method = document.getElementById("abonar-reserva-method").value;
      const res = State.reservas[idx];
      
      if (res && amountStr) {
        const amount = parseInt(amountStr, 10);
        if (amount > 0) {
          res.amount = (parseInt(res.amount, 10) || 0) + amount;
          
          if (method) {
            if (!res.paymentMethod) {
              res.paymentMethod = method;
            } else if (!res.paymentMethod.includes(method)) {
              res.paymentMethod += " / " + method;
            }
          }
          
          State.save();
          renderReservasTable();
          document.getElementById("modal-abonar-reserva").classList.add("hidden");
          showToast("Abono registrado correctamente", "success");
        }
      }
    });
  }

  // Submit crear reserva
  document.getElementById("form-create-reserva").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = document.getElementById("reserva-name").value.trim();
    const idCard = document.getElementById("reserva-id").value.trim();
    const phone = document.getElementById("reserva-phone").value.trim();
    const sku = document.getElementById("reserva-product-select").value;
    const amountVal = document.getElementById("reserva-amount").value;
    const amount = parsePriceInput(amountVal);
    const paymentMethod = document.getElementById("reserva-payment-method").value;
    const bankVal = document.getElementById("reserva-bank").value.trim();
    const otherVal = document.getElementById("reserva-other-method").value.trim();
    const receiptFileEl = document.getElementById("reserva-receipt");

    if (!sku) {
      showCustomAlert("Por favor seleccione un producto.");
      return;
    }
    if (amount <= 0) {
      showCustomAlert("Por favor ingrese un abono mayor a 0.");
      return;
    }
    if (phone.length !== 10) {
      showCustomAlert("El teléfono debe tener exactamente 10 dígitos.");
      return;
    }
    if (!paymentMethod) {
      showCustomAlert("Por favor seleccione un medio de pago.");
      return;
    }
    if (paymentMethod === "Transferencia" && !bankVal) {
      showCustomAlert("Por favor indique el banco para la transferencia.");
      return;
    }
    if (paymentMethod === "Otro" && !otherVal) {
      showCustomAlert("Por favor especifique el medio de pago.");
      return;
    }

    let receiptBase64 = "";
    if (receiptFileEl.files.length > 0) {
      const file = receiptFileEl.files[0];
      if (file.size > 10 * 1024 * 1024) {
        showCustomAlert("El soporte excede el tamaño máximo permitido de 10MB.");
        return;
      }
      if (!file.type.startsWith("image/")) {
        showCustomAlert("El archivo soporte debe ser una imagen.");
        return;
      }
      try {
        receiptBase64 = await compressImageToBase64(file);
      } catch (err) {
        console.error("Error al procesar la imagen:", err);
        showCustomAlert("Ocurrió un error al procesar la imagen de soporte.");
        return;
      }
    }

    let finalPaymentMethod = paymentMethod;
    if (paymentMethod === "Transferencia") {
      finalPaymentMethod = `Transferencia (${bankVal})`;
    } else if (paymentMethod === "Otro") {
      finalPaymentMethod = `Otro (${otherVal})`;
    }

    const id = `RES-${String(State.reservas.length + 1).padStart(4, "0")}`;
    const date = getLocalTodayYMD();
    State.reservas.push({ 
      id, 
      date, 
      name, 
      idCard, 
      phone, 
      sku, 
      amount, 
      paymentMethod: finalPaymentMethod, 
      receipt: receiptBase64, 
      archived: false 
    });
    State.save();
    
    // Resetear formulario
    document.getElementById("form-create-reserva").reset();
    initReservasModule();
    showCustomAlert("✅ Reserva registrada con éxito.");
  });

  // Cerrar modal
  document.getElementById("btn-close-reserva-modal").onclick = function() {
    document.getElementById("modal-reserva-ship").classList.add("hidden");
  };

  // Submit procesar envío y archivar (Atómico en servidor: Reserva + Salida de Inventario)
  document.getElementById("form-reserva-ship").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (_isSubmittingReservaShip) return;

    const idx = parseInt(document.getElementById("reserva-ship-idx").value, 10);
    const date = document.getElementById("reserva-ship-date").value;
    const ean = document.getElementById("reserva-ship-ean").value.trim();
    const invoice = document.getElementById("reserva-ship-invoice").value.trim();
    const payMethod = document.getElementById("reserva-ship-pay-method").value;
    const payAmountVal = document.getElementById("reserva-ship-pay-amount").value;
    const payAmount = parsePriceInput(payAmountVal);

    if (idx >= 0 && idx < State.reservas.length) {
      const res = State.reservas[idx];
      const p = State.products.find(prod => prod.sku === res.sku);
      const isMe = p && p.category === "ME";

      let sourceWarehouse = "";
      let serialsList = [];

      if (isMe) {
        serialsList = [ean];
        for (const w of State.warehouses) {
          if (getAvailableSerials(res.sku, w).includes(ean)) {
            sourceWarehouse = w;
            break;
          }
        }
      } else {
        sourceWarehouse = ean;
      }

      if (!sourceWarehouse) {
        showCustomAlert("❌ No se pudo determinar la bodega de origen para descontar el inventario.");
        return;
      }

      if (!_currentReservaShipIdempotencyKey) {
        _currentReservaShipIdempotencyKey = generateIdempotencyKey();
      }

      const shipFormEl = document.getElementById("form-reserva-ship");
      const shipSubmitBtn = shipFormEl ? shipFormEl.querySelector('button[type="submit"]') : null;
      const origBtnHtml = shipSubmitBtn ? shipSubmitBtn.innerHTML : "";

      _isSubmittingReservaShip = true;
      _activeTransactionalWrites++;
      if (shipSubmitBtn) {
        shipSubmitBtn.disabled = true;
        shipSubmitBtn.innerHTML = "Procesando despacho...";
      }

      const shipEanVal = isMe ? ean : (p ? p.barcode : "");
      const clientStr = `Nombre: ${res.name.toUpperCase()} | Cédula: ${res.idCard} | Contacto: ${res.phone}`;
      const salidaPayload = {
        date: date,
        warehouse: sourceWarehouse,
        pve: "Reserva",
        items: [{
          sku: res.sku,
          name: p ? p.name : res.sku,
          category: p ? p.category : "",
          qty: 1,
          price: res.amount + payAmount,
          warehouse: sourceWarehouse,
          serials: serialsList
        }],
        client: clientStr,
        carrier: "Envío Reserva",
        carrierGuide: "",
        shippingCost: 0,
        seller: "Sistema Reservas",
        channel: "Reservas",
        mastershop: "No",
        facturaElectronica: "No",
        ean: shipEanVal,
        notes: `Despacho de Reserva ${res.id}. Factura: ${invoice}`
      };

      try {
        const apiRes = await fetch("/api/salidas/create-atomic", {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "X-Idempotency-Key": _currentReservaShipIdempotencyKey
          },
          body: JSON.stringify({
            idempotency_key: _currentReservaShipIdempotencyKey,
            salida: salidaPayload,
            reserva_update: {
              id: res.id,
              shipDate: date,
              shipEan: shipEanVal,
              shipInvoice: invoice,
              shipPayMethod: payMethod,
              shipPayAmount: payAmount
            }
          })
        });

        const resJson = await apiRes.json().catch(() => ({}));
        if (!apiRes.ok) {
          if (apiRes.status === 409) {
            _currentReservaShipIdempotencyKey = generateIdempotencyKey();
            fetchInitialState(false);
          }
          showCustomAlert(resJson.error || "No se pudo procesar el despacho de la reserva.", "error");
          return;
        }

        const savedSalida = resJson.salida;
        const savedReserva = resJson.reserva || {
          ...res,
          archived: true,
          shipDate: date,
          shipEan: shipEanVal,
          shipInvoice: invoice,
          shipPayMethod: payMethod,
          shipPayAmount: payAmount,
          salidaId: savedSalida.id
        };
        const liveReserva = { ...savedReserva };
        if (liveReserva.receipt === "__LAZY_IMAGE__" && res.receipt) {
          liveReserva.receipt = res.receipt;
        }

        upsertStateRecord("salidas", savedSalida, "id");
        upsertStateRecord("reservas", liveReserva, "id", savedReserva);

        _currentReservaShipIdempotencyKey = null;
        document.getElementById("modal-reserva-ship").classList.add("hidden");
        renderReservasTable();
        updateSummaryWidget();
        showCustomAlert(`✅ Reserva archivada y Salida ${savedSalida.id} generada con éxito.`);
      } catch (err) {
        console.error("Error al despachar reserva:", err);
        showCustomAlert("Error de conexión al despachar la reserva. Puede reintentar sin duplicar la salida.", "error");
      } finally {
        _activeTransactionalWrites = Math.max(0, _activeTransactionalWrites - 1);
        _isSubmittingReservaShip = false;
        if (shipSubmitBtn) {
          shipSubmitBtn.disabled = false;
          shipSubmitBtn.innerHTML = origBtnHtml;
        }
      }
    }
  });

  // Close handlers
  document.getElementById("btn-close-reserva-modal").addEventListener("click", () => {
    document.getElementById("modal-reserva-ship").classList.add("hidden");
  });
  document.getElementById("btn-close-reserva-cancel-modal").addEventListener("click", () => {
    document.getElementById("modal-reserva-cancel").classList.add("hidden");
  });

  // Submit cancelar reserva
  document.getElementById("form-reserva-cancel").addEventListener("submit", (e) => {
    e.preventDefault();
    const idx = parseInt(document.getElementById("reserva-cancel-idx").value);
    const date = document.getElementById("reserva-cancel-date").value;
    const reason = document.getElementById("reserva-cancel-reason").value.trim().toUpperCase();
    const refund = document.getElementById("reserva-cancel-refund").value.trim().toUpperCase();

    if (idx >= 0 && idx < State.reservas.length) {
      const res = State.reservas[idx];
      res.archived = true;
      res.status = "Cancelada";
      res.cancelDate = date;
      res.cancelReason = reason;
      res.cancelRefund = refund;

      State.save();
      document.getElementById("modal-reserva-cancel").classList.add("hidden");
      renderReservasTable();
      showCustomAlert("✅ Reserva cancelada correctamente.");
    }
  });
})();


function renderBackupsTable() {
  const tbody = document.querySelector("#table-backups-log tbody");
  if (!tbody) return;
  tbody.innerHTML = "";

  if (State.backupsLog.length === 0) {
    tbody.innerHTML = `<tr><td colspan="5" class="text-center text-muted">No hay registros de backups ejecutados.</td></tr>`;
    return;
  }

  // Ordenar por fecha descendente
  const sortedLog = [...State.backupsLog].sort((a, b) => new Date(b.date.replace(" ", "T")) - new Date(a.date.replace(" ", "T")));

  sortedLog.forEach(log => {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><span class="font-sm">${log.date}</span></td>
      <td><span class="badge badge-teal">${log.frequency}</span></td>
      <td><span class="font-sm" title="${log.emails}">${log.emails.length > 25 ? log.emails.substr(0, 25) + '...' : log.emails}</span></td>
      <td><span class="badge badge-success"><i data-lucide="check" style="width: 10px; height: 10px; vertical-align: middle; margin-right: 2px;"></i> ${log.status}</span></td>
      <td>
        <button class="btn btn-secondary btn-sm btn-download-backup" data-filename="${log.filename}">
          <i data-lucide="download"></i>
        </button>
      </td>
    `;
    tbody.appendChild(tr);
  });

  document.querySelectorAll(".btn-download-backup").forEach(btn => {
    btn.onclick = async function() {
      downloadSystemBackup(this.getAttribute("data-filename"));
    };
  });
  lucide.createIcons();
}

function downloadSystemBackup(filename) {
  const cleanState = {
    users: State.users,
    products: State.products,
    warehouses: State.warehouses,
    carriers: State.carriers,
    sellers: State.sellers,
    pve: State.pve,
    backup: State.backup,
    ingresos: State.ingresos,
    salidas: State.salidas,
    traslados: State.traslados,
    reservas: State.reservas,
    garantias: State.garantias,
    pedidosAccesorios: State.pedidosAccesorios
  };
  const dataStr = "data:text/json;charset=utf-8," + encodeURIComponent(JSON.stringify(cleanState, null, 2));
  const downloadAnchor = document.createElement('a');
  downloadAnchor.setAttribute("href",     dataStr);
  downloadAnchor.setAttribute("download", filename);
  document.body.appendChild(downloadAnchor);
  downloadAnchor.click();
  downloadAnchor.remove();
}

// ==========================================================================
// MÓDULO DE GESTIÓN DE GARANTÍAS
// ==========================================================================

let tempGarantiaMePieces = [];

function initGarantiasModule() {
  const today = getLocalTodayYMD();
  
  tempGarantiaMePieces = [];
  
  const tymFechaVenta = document.getElementById("garantia-tym-fecha-venta");
  const tymFechaIngreso = document.getElementById("garantia-tym-fecha-ingreso");
  const tymFechaEntrega = document.getElementById("garantia-tym-fecha-entrega");
  const meFechaVenta = document.getElementById("garantia-me-fecha-venta");
  const meFechaIngreso = document.getElementById("garantia-me-fecha-ingreso");
  const meFechaEntrega = document.getElementById("garantia-me-fecha-entrega");

  if (tymFechaVenta) tymFechaVenta.value = "";
  if (tymFechaIngreso) tymFechaIngreso.value = today;
  if (tymFechaEntrega) tymFechaEntrega.value = "";
  if (meFechaVenta) meFechaVenta.value = "";
  if (meFechaIngreso) meFechaIngreso.value = today;
  if (meFechaEntrega) meFechaEntrega.value = "";

  // Reset switches and conditional blocks
  const tymAplica = document.getElementById("garantia-tym-aplica");
  if (tymAplica) {
    tymAplica.checked = false;
    const condDiv = document.getElementById("garantia-tym-cond-proveedor");
    if (condDiv) condDiv.classList.add("hidden");
  }
  const tymProveedor = document.getElementById("garantia-tym-proveedor");
  if (tymProveedor) tymProveedor.checked = false;

  const meAplica = document.getElementById("garantia-me-aplica");
  if (meAplica) {
    meAplica.checked = false;
    const condDiv = document.getElementById("garantia-me-cond-proveedor");
    if (condDiv) condDiv.classList.add("hidden");
  }
  const meProveedor = document.getElementById("garantia-me-proveedor");
  if (meProveedor) meProveedor.checked = false;

  const meObservaciones = document.getElementById("garantia-me-observaciones");
  if (meObservaciones) meObservaciones.value = "";

  // Populate product dropdowns
  const tymProductSelect = document.getElementById("garantia-tym-producto");
  if (tymProductSelect) {
    const tymProds = State.products
      .filter(p => p.category === "T&M")
      .sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
    tymProductSelect.innerHTML = '<option value="">Seleccione un producto...</option>' +
      tymProds.map(p => `<option value="${p.sku}">${p.name}</option>`).join("");
  }

  const meProductSelect = document.getElementById("garantia-me-producto");
  if (meProductSelect) {
    const meProds = State.products
      .filter(p => p.category === "ME")
      .sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
    meProductSelect.innerHTML = '<option value="">Seleccione un producto...</option>' +
      meProds.map(p => `<option value="${p.sku}">${p.name}</option>`).join("");
  }

  // Populate defective pieces dropdown (Accesorios ME)
  const mePiezaSelect = document.getElementById("garantia-me-pieza-select");
  if (mePiezaSelect) {
    const accProds = State.products
      .filter(p => p.category === "Accesorios ME")
      .sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
    mePiezaSelect.innerHTML = '<option value="">Seleccione una pieza...</option>' +
      accProds.map(p => `<option value="${p.sku}">${p.name}</option>`).join("");
  }

  // Reset file inputs
  const tymFile = document.getElementById("garantia-tym-evidencia");
  const meFile = document.getElementById("garantia-me-evidencia");
  if (tymFile) tymFile.value = "";
  if (meFile) meFile.value = "";

  // Reset tab selection to show placeholder and hide forms
  const btnTym = document.getElementById("btn-tab-tym");
  const btnMe = document.getElementById("btn-tab-me");
  if (btnTym) btnTym.classList.remove("active");
  if (btnMe) btnMe.classList.remove("active");

  const panelTym = document.getElementById("panel-garantia-tym");
  const panelMe = document.getElementById("panel-garantia-me");
  if (panelTym) panelTym.classList.remove("active");
  if (panelMe) panelMe.classList.remove("active");

  const placeholder = document.getElementById("panel-garantia-placeholder");
  if (placeholder) placeholder.classList.remove("hidden");

  renderTempGarantiaMePiecesTable();
  renderGarantiasTable();
}

function renderTempGarantiaMePiecesTable() {
  const tbody = document.querySelector("#table-temp-garantia-me-pieces tbody");
  const emptyState = document.getElementById("temp-garantia-me-pieces-empty");
  if (!tbody) return;
  tbody.innerHTML = "";

  if (tempGarantiaMePieces.length === 0) {
    if (emptyState) emptyState.classList.remove("hidden");
    return;
  }

  if (emptyState) emptyState.classList.add("hidden");

  tempGarantiaMePieces.forEach((item, index) => {
    const tr = document.createElement("tr");

    const p = State.products.find(prod => prod.sku === item.pieceSku);
    const label = p ? `${p.sku} - ${p.name}` : item.pieceSku;

    const aplicaText = item.aplica === "Si" ? "Sí" : "No";
    const proveedorText = item.aplica === "Si" ? (item.proveedor === "Si" ? "Sí" : "No") : "-";
    const obsText = item.observaciones || "-";
    const displayObs = obsText.length > 25 ? obsText.substring(0, 25) + "..." : obsText;

    tr.innerHTML = `
      <td><span class="font-sm" title="${label}">${label.length > 30 ? label.substr(0, 30) + '...' : label}</span></td>
      <td style="text-align: center;">${aplicaText}</td>
      <td style="text-align: center;">${proveedorText}</td>
      <td><span class="font-sm" title="${obsText}">${displayObs}</span></td>
      <td style="text-align: center;">
        <button type="button" class="btn btn-danger btn-sm btn-remove-temp-me-piece" data-idx="${index}" style="padding: 2px 6px;">
          <i data-lucide="minus-circle" style="width: 12px; height: 12px;"></i>
        </button>
      </td>
    `;
    tbody.appendChild(tr);
  });

  // Bind removal
  document.querySelectorAll(".btn-remove-temp-me-piece").forEach(btn => {
    btn.onclick = async function() {
      const idx = parseInt(this.getAttribute("data-idx"));
      tempGarantiaMePieces.splice(idx, 1);
      renderTempGarantiaMePiecesTable();
    };
  });

  lucide.createIcons();
}

async function saveGarantia(type, formData, fileInputId) {
  const fileInput = document.getElementById(fileInputId);
  
  const proceedSave = (evidenceData) => {
    let maxNum = 0;
    State.garantias.forEach(g => {
      if (g.id && g.id.startsWith("GAR-")) {
        const num = parseInt(g.id.replace("GAR-", ""));
        if (!isNaN(num) && num > maxNum) maxNum = num;
      }
    });
    const id = `GAR-${String(maxNum + 1).padStart(4, "0")}`;
    
    const record = {
      id,
      type,
      ...formData,
      evidence: evidenceData
    };
    
    State.garantias.push(record);
    State.save();
    
    // Reset form
    const formId = type === 'tym' ? 'form-garantia-tym' : 'form-garantia-me';
    document.getElementById(formId).reset();
    
    // Hide conditional groups
    const condId = type === 'tym' ? 'garantia-tym-cond-proveedor' : 'garantia-me-cond-proveedor';
    document.getElementById(condId).classList.add('hidden');
    
    initGarantiasModule();
    showCustomAlert(`✅ Garantía ${id} registrada con éxito.`);
  };

  if (fileInput && fileInput.files.length > 0) {
    const file = fileInput.files[0];
    if (file.size > 10 * 1024 * 1024) {
      showCustomAlert("❌ El archivo es demasiado grande. El tamaño máximo permitido es 10MB.");
      return;
    }
    
    if (file.type.startsWith("image/")) {
      try {
        const compressedBase64 = await compressImageToBase64(file);
        proceedSave({
          name: file.name,
          type: file.type,
          data: compressedBase64
        });
      } catch (error) {
        console.error("Error al procesar la imagen de evidencia:", error);
        showCustomAlert("❌ Error al procesar la imagen de evidencia.");
      }
    } else {
      const reader = new FileReader();
      reader.onload = function(e) {
        proceedSave({
          name: file.name,
          type: file.type,
          data: e.target.result
        });
      };
      reader.onerror = function() {
        showCustomAlert("❌ Error al leer el archivo de evidencia.");
      };
      reader.readAsDataURL(file);
    }
  } else {
    proceedSave(null);
  }
}

function downloadEvidencia(base64Data, filename) {
  const downloadAnchor = document.createElement('a');
  downloadAnchor.setAttribute("href", base64Data);
  downloadAnchor.setAttribute("download", filename);
  document.body.appendChild(downloadAnchor);
  downloadAnchor.click();
  downloadAnchor.remove();
}

function renderGarantiasTable() {
  const tbody = document.querySelector("#table-garantias tbody");
  if (!tbody) return;
  tbody.innerHTML = "";

  if (State.garantias.length === 0) {
    tbody.innerHTML = `<tr><td colspan="7" class="text-center text-muted">No hay registros de garantías.</td></tr>`;
    return;
  }

  State.garantias.forEach(gar => {
    const tr = document.createElement("tr");
    
    const p = State.products.find(prod => prod.sku === gar.sku);
    const prodLabel = p ? `${p.sku} - ${p.name}` : gar.sku;

    const aplicaBadge = gar.aplica === "Si" 
      ? '<span class="badge badge-success">Sí</span>' 
      : '<span class="badge badge-danger">No</span>';

    const provLabel = gar.aplica === "Si"
      ? (gar.proveedor === "Si" ? "Sí" : "No")
      : "-";

    let evidenceBtn = "-";
    if (gar.evidence) {
      evidenceBtn = `
        <button class="btn btn-secondary btn-sm btn-download-gar-evidencia" data-id="${gar.id}" title="Descargar Evidencia">
          <i data-lucide="download" style="width: 12px; height: 12px;"></i>
        </button>
      `;
    }

    tr.innerHTML = `
      <td><span class="text-bold">${gar.id}</span></td>
      <td><span class="font-sm" title="${prodLabel}">${prodLabel.length > 30 ? prodLabel.substr(0, 30) + '...' : prodLabel}</span></td>
      <td>${gar.fechaIngreso}</td>
      <td>${aplicaBadge}</td>
      <td>${provLabel}</td>
      <td class="text-center">${evidenceBtn}</td>
      <td>
        <div style="display: flex; gap: 4px;">
          <button class="btn btn-primary btn-sm btn-view-garantia" data-id="${gar.id}">
            <i data-lucide="eye" style="width: 12px; height: 12px;"></i> Ver
          </button>
          <button class="btn btn-danger btn-sm btn-delete-garantia" data-id="${gar.id}">
            <i data-lucide="trash-2" style="width: 12px; height: 12px;"></i>
          </button>
        </div>
      </td>
    `;
    tbody.appendChild(tr);
  });

  // Bind downloads
  document.querySelectorAll(".btn-download-gar-evidencia").forEach(btn => {
    btn.onclick = async function() {
      const id = this.getAttribute("data-id");
      const gar = State.garantias.find(g => g.id === id);
      if (gar && gar.evidence) {
        if (gar.evidence.data === "__LAZY_IMAGE__") {
          try {
            const r = await fetch(`/api/garantias/${encodeURIComponent(gar.id)}`);
            const fullGar = await r.json();
            if (fullGar && fullGar.evidence) {
              gar.evidence = fullGar.evidence;
              if (previousStateSnapshot && previousStateSnapshot.garantias) {
                const snapItem = previousStateSnapshot.garantias.find(x => x.id === gar.id);
                if (snapItem) snapItem.evidence = fullGar.evidence;
              }
            }
          } catch (e) {
            console.error("Error cargando evidencia:", e);
          }
        }
        downloadEvidencia(gar.evidence.data, gar.evidence.name);
      }
    };
  });

  // Bind view detail
  document.querySelectorAll(".btn-view-garantia").forEach(btn => {
    btn.onclick = async function() {
      const id = this.getAttribute("data-id");
      openGarantiaDetailModal(id);
    };
  });

  // Bind delete
  document.querySelectorAll(".btn-delete-garantia").forEach(btn => {
    btn.onclick = async function() {
      const id = this.getAttribute("data-id");
      if (await showCustomConfirm(`¿Está seguro de eliminar el registro de garantía ${id}?`)) {
        State.garantias = State.garantias.filter(g => g.id !== id);
        State.save();
        renderGarantiasTable();
      }
    };
  });

  lucide.createIcons();
}

function openGarantiaDetailModal(id) {
  const gar = State.garantias.find(g => g.id === id);
  if (!gar) return;

  const modal = document.getElementById("modal-container");
  const modalCard = modal ? modal.querySelector(".modal-card") : null;
  if (modalCard) modalCard.classList.remove("modal-card-lg");
  const modalTitle = document.getElementById("modal-title");
  const modalContent = document.getElementById("modal-content");

  modalTitle.textContent = `Detalles de Garantía: ${gar.id}`;
  
  const p = State.products.find(prod => prod.sku === gar.sku);
  const prodLabel = p ? `${p.sku} - ${p.name}` : gar.sku;

  let detailsHTML = "";
  
  if (gar.type === "me") {
    let piecesRows = `<tr><td colspan="4" class="text-center text-muted" style="padding: 10px;">Sin piezas registradas</td></tr>`;
    if (gar.pieces && gar.pieces.length > 0) {
      piecesRows = gar.pieces.map(item => {
        const prod = State.products.find(p => p.sku === (item.pieceSku || item));
        const name = prod ? `${prod.sku} - ${prod.name}` : (item.pieceSku || item);
        
        // Handle cases where item might be a legacy string SKU
        const aplicaText = (item && item.aplica) ? (item.aplica === "Si" ? "Sí" : "No") : (gar.aplica === "Si" ? "Sí" : "No");
        const proveedorText = (item && item.aplica) ? (item.aplica === "Si" ? (item.proveedor === "Si" ? "Sí" : "No") : "-") : (gar.aplica === "Si" ? (gar.proveedor === "Si" ? "Sí" : "No") : "-");
        const obs = (item && item.observaciones) ? item.observaciones : (gar.observaciones || "Ninguna");

        return `
          <tr>
            <td style="padding: 6px 8px;"><span class="font-sm" title="${name}">${name}</span></td>
            <td style="text-align: center; padding: 6px 8px;">${aplicaText}</td>
            <td style="text-align: center; padding: 6px 8px;">${proveedorText}</td>
            <td style="padding: 6px 8px;"><span class="font-sm">${obs}</span></td>
          </tr>
        `;
      }).join("");
    }

    detailsHTML = `
      <div class="modal-detail-item"><span class="label">Cliente</span><span class="value">${gar.clienteName || '-'}</span></div>
      <div class="modal-detail-item"><span class="label">Cédula</span><span class="value">${gar.clienteCedula || '-'}</span></div>
      <div class="modal-detail-item"><span class="label">Teléfono</span><span class="value">${gar.clienteTelefono || '-'}</span></div>
      <div class="modal-detail-item modal-detail-spacer" style="opacity: 0;"></div> <!-- Alineación -->
      
      <div style="grid-column: span 2; margin-top: 8px;">
        <span class="label" style="font-size: 0.7rem; font-weight: 600; color: var(--text-muted); text-transform: uppercase;">Piezas con Novedad</span>
        <div class="table-responsive" style="border: 1px solid var(--border-color); border-radius: var(--radius-sm); max-height: 180px; overflow-y: auto; margin-top: 6px;">
          <table class="table table-striped" style="font-size: 0.8rem; margin-bottom: 0;">
            <thead>
              <tr>
                <th style="padding: 6px 8px;">Pieza</th>
                <th style="width: 80px; text-align: center; padding: 6px 8px;">¿Aplica?</th>
                <th style="width: 100px; text-align: center; padding: 6px 8px;">Proveedor</th>
                <th style="padding: 6px 8px;">Observaciones</th>
              </tr>
            </thead>
            <tbody>
              ${piecesRows}
            </tbody>
          </table>
        </div>
      </div>
    `;
  } else {
    detailsHTML = `
      <div class="modal-detail-item"><span class="label">¿Aplica Garantía?</span><span class="value">${gar.aplica === 'Si' ? 'Sí' : 'No'}</span></div>
      <div class="modal-detail-item"><span class="label">¿Solicita Pieza a Proveedor?</span><span class="value">${gar.aplica === 'Si' ? (gar.proveedor === 'Si' ? 'Sí' : 'No') : '-'}</span></div>
      <div class="modal-detail-item" style="grid-column: span 2;"><span class="label">Observaciones</span><span class="value">${gar.observaciones || 'Ninguna'}</span></div>
    `;
  }

  let evidenceHTML = `
    <div class="modal-detail-item" style="grid-column: span 2;">
      <span class="label">Evidencia Digital</span>
      <span class="value">Sin evidencia adjunta</span>
    </div>
  `;

  if (gar.evidence) {
    evidenceHTML = `
      <div class="modal-detail-item" style="grid-column: span 2;">
        <span class="label">Evidencia Digital</span>
        <span class="value">
          <button class="btn btn-secondary btn-sm" id="btn-modal-download-evidencia" style="display: inline-flex; align-items: center; gap: 6px;">
            <i data-lucide="download" style="width: 14px; height: 14px;"></i> Descargar (${gar.evidence.name})
          </button>
        </span>
      </div>
    `;
  }

  modalContent.innerHTML = `
    <div class="modal-detail-grid">
      <div class="modal-detail-item"><span class="label">Tipo Formulario</span><span class="value">${gar.type === 'tym' ? 'T&M' : 'ME'}</span></div>
      <div class="modal-detail-item"><span class="label">Producto</span><span class="value">${prodLabel}</span></div>
      <div class="modal-detail-item"><span class="label">EAN</span><span class="value">${gar.ean}</span></div>
      <div class="modal-detail-item"><span class="label">Fecha Venta</span><span class="value">${gar.fechaVenta}</span></div>
      <div class="modal-detail-item"><span class="label">Fecha Ingreso</span><span class="value">${gar.fechaIngreso}</span></div>
      <div class="modal-detail-item"><span class="label">Fecha Entrega</span><span class="value">${gar.fechaEntrega || '-'}</span></div>
      ${detailsHTML}
      ${evidenceHTML}
    </div>
  `;

  if (gar.evidence) {
    document.getElementById("btn-modal-download-evidencia").onclick = async function() {
      if (gar.evidence.data === "__LAZY_IMAGE__") {
        try {
          const r = await fetch(`/api/garantias/${encodeURIComponent(gar.id)}`);
          const fullGar = await r.json();
          if (fullGar && fullGar.evidence) {
            gar.evidence = fullGar.evidence;
            if (previousStateSnapshot && previousStateSnapshot.garantias) {
              const snapItem = previousStateSnapshot.garantias.find(x => x.id === gar.id);
              if (snapItem) snapItem.evidence = fullGar.evidence;
            }
          }
        } catch (e) {
          console.error("Error cargando evidencia:", e);
        }
      }
      downloadEvidencia(gar.evidence.data, gar.evidence.name);
    };
  }

  modal.classList.remove("hidden");
  lucide.createIcons();
}

// ==========================================================================
// MÓDULO SOLICITUD DE PEDIDOS (ACCESORIOS)
// ==========================================================================

let tempPedidoItems = [];

function initPedidosAccesoriosModule() {
  tempPedidoItems = [];

  const accSelect = document.getElementById("pedido-accesorio");
  if (accSelect) {
    const accProds = State.products
      .filter(p => p.category === "Accesorios ME")
      .sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
    accSelect.innerHTML = '<option value="">Seleccione un accesorio...</option>' +
      accProds.map(p => `<option value="${p.sku}">${p.name}</option>`).join("");
  }

  const prodSelect = document.getElementById("pedido-producto-garantia");
  if (prodSelect) {
    const relProds = State.products
      .filter(p => p.category === "ME" || p.category === "Accesorios ME")
      .sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
    prodSelect.innerHTML = '<option value="">Seleccione un producto...</option>' +
      relProds.map(p => `<option value="${p.sku}">${p.name}</option>`).join("");
  }

  // Reset inputs
  const qtyInput = document.getElementById("pedido-cantidad");
  if (qtyInput) qtyInput.value = "1";

  const esGarantiaCheck = document.getElementById("pedido-es-garantia");
  if (esGarantiaCheck) esGarantiaCheck.checked = false;

  const form = document.getElementById("form-pedido-accesorios");
  if (form) form.reset();

  // Hide conditional blocks
  const condGar = document.getElementById("pedido-cond-garantia");
  const condLlego = document.getElementById("pedido-cond-llego");
  if (condGar) condGar.classList.add("hidden");
  if (condLlego) condLlego.classList.add("hidden");

  renderTempPedidoItemsTable();
  renderPedidosAccesoriosTable();
}

function renderTempPedidoItemsTable() {
  const tbody = document.querySelector("#table-temp-pedido-items tbody");
  const emptyState = document.getElementById("temp-pedido-empty-state");
  if (!tbody) return;
  tbody.innerHTML = "";

  if (tempPedidoItems.length === 0) {
    if (emptyState) emptyState.classList.remove("hidden");
    return;
  }

  if (emptyState) emptyState.classList.add("hidden");

  tempPedidoItems.forEach((item, index) => {
    const tr = document.createElement("tr");

    const acc = State.products.find(p => p.sku === item.accesorioSku);
    const accLabel = acc ? `${acc.sku} - ${acc.name}` : item.accesorioSku;

    let garText = "No";
    if (item.esGarantia) {
      const rel = State.products.find(p => p.sku === item.garantiasSku);
      garText = `Sí (${rel ? rel.sku : item.garantiasSku})`;
    }

    tr.innerHTML = `
      <td><span class="font-sm" title="${accLabel}">${accLabel.length > 25 ? accLabel.substr(0, 25) + '...' : accLabel}</span></td>
      <td>${item.qty}</td>
      <td><span class="badge ${item.esGarantia ? 'badge-teal' : 'badge-secondary'}">${garText}</span></td>
      <td style="text-align: center;">
        <button type="button" class="btn btn-danger btn-sm btn-remove-temp-pedido-item" data-idx="${index}" style="padding: 2px 6px;">
          <i data-lucide="minus-circle" style="width: 12px; height: 12px;"></i>
        </button>
      </td>
    `;
    tbody.appendChild(tr);
  });

  // Bind removal
  document.querySelectorAll(".btn-remove-temp-pedido-item").forEach(btn => {
    btn.onclick = async function() {
      const idx = parseInt(this.getAttribute("data-idx"));
      tempPedidoItems.splice(idx, 1);
      renderTempPedidoItemsTable();
    };
  });

  lucide.createIcons();
}

function renderPedidosAccesoriosTable() {
  const tbody = document.querySelector("#table-pedidos-accesorios tbody");
  if (!tbody) return;
  tbody.innerHTML = "";

  const filterPendientes = document.getElementById("filter-pedidos-pendientes").checked;
  let list = State.pedidosAccesorios;
  if (filterPendientes) {
    list = list.filter(p => p.llego === "No");
  }

  if (list.length === 0) {
    tbody.innerHTML = `<tr><td colspan="6" class="text-center text-muted">No hay registros de pedidos.</td></tr>`;
    return;
  }

  list.forEach(ped => {
    const tr = document.createElement("tr");

    // Summary of accessories in the list
    const itemsText = (ped.items || []).map(item => {
      const prod = State.products.find(p => p.sku === item.accesorioSku);
      return `${item.qty}x ${prod ? prod.name : item.accesorioSku}`;
    }).join(", ");

    // Any warranty?
    const hasWarranty = (ped.items || []).some(item => item.esGarantia);
    const esGarantiaLabel = hasWarranty
      ? '<span class="badge badge-teal">Sí</span>'
      : '<span class="badge badge-secondary">No</span>';

    const llegoBadge = ped.llego === "Si"
      ? '<span class="badge badge-success">Recibido</span>'
      : '<span class="badge badge-warning">Pendiente</span>';

    const fechaLlegadaLabel = ped.llego === "Si" ? ped.fechaLlegada : "-";

    let receiveBtn = "";
    if (ped.llego === "No") {
      receiveBtn = `
        <button class="btn btn-success btn-sm btn-receive-pedido" data-id="${ped.id}" title="Marcar como Recibido">
          <i data-lucide="check" style="width: 12px; height: 12px;"></i> Recibir
        </button>
      `;
    }

    tr.innerHTML = `
      <td><span class="text-bold">${ped.id}</span></td>
      <td><span class="font-sm" title="${itemsText}">${itemsText.length > 35 ? itemsText.substr(0, 35) + '...' : itemsText}</span></td>
      <td>${esGarantiaLabel}</td>
      <td>${llegoBadge}</td>
      <td>${fechaLlegadaLabel}</td>
      <td>
        <div style="display: flex; gap: 4px;">
          <button class="btn btn-primary btn-sm btn-view-pedido" data-id="${ped.id}" title="Ver Detalle">
            <i data-lucide="eye" style="width: 12px; height: 12px;"></i> Ver
          </button>
          ${receiveBtn}
          <button class="btn btn-danger btn-sm btn-delete-pedido" data-id="${ped.id}" title="Eliminar">
            <i data-lucide="trash-2" style="width: 12px; height: 12px;"></i>
          </button>
        </div>
      </td>
    `;
    tbody.appendChild(tr);
  });

  // Bind view detail
  document.querySelectorAll(".btn-view-pedido").forEach(btn => {
    btn.onclick = async function() {
      const id = this.getAttribute("data-id");
      openPedidoDetailModal(id);
    };
  });

  // Bind receive
  document.querySelectorAll(".btn-receive-pedido").forEach(btn => {
    btn.onclick = async function() {
      const id = this.getAttribute("data-id");
      const ped = State.pedidosAccesorios.find(p => p.id === id);
      if (ped) {
        const today = new Date().toISOString().split("T")[0];
        const dateVal = prompt("Ingrese la fecha de llegada (AAAA-MM-DD):", today);
        if (dateVal !== null) {
          ped.llego = "Si";
          ped.fechaLlegada = dateVal || today;
          State.save();
          renderPedidosAccesoriosTable();
        }
      }
    };
  });

  // Bind delete
  document.querySelectorAll(".btn-delete-pedido").forEach(btn => {
    btn.onclick = async function() {
      const id = this.getAttribute("data-id");
      if (await showCustomConfirm(`¿Está seguro de eliminar la solicitud de pedido ${id}?`)) {
        State.pedidosAccesorios = State.pedidosAccesorios.filter(p => p.id !== id);
        State.save();
        renderPedidosAccesoriosTable();
      }
    };
  });

  lucide.createIcons();
}

function openPedidoDetailModal(id) {
  const ped = State.pedidosAccesorios.find(p => p.id === id);
  if (!ped) return;

  const modal = document.getElementById("modal-container");
  const modalCard = modal ? modal.querySelector(".modal-card") : null;
  if (modalCard) modalCard.classList.remove("modal-card-lg");
  const modalTitle = document.getElementById("modal-title");
  const modalContent = document.getElementById("modal-content");

  modalTitle.textContent = `Detalles de Pedido: ${ped.id}`;

  const headerHTML = `
    <div class="modal-detail-grid">
      <div class="modal-detail-item"><span class="label">Estado</span><span class="value">${ped.llego === 'Si' ? 'Recibido' : 'Pendiente'}</span></div>
      <div class="modal-detail-item"><span class="label">Fecha de Llegada</span><span class="value">${ped.llego === 'Si' ? ped.fechaLlegada : '-'}</span></div>
    </div>
  `;

  let tableRows = "";
  (ped.items || []).forEach((item, index) => {
    const acc = State.products.find(p => p.sku === item.accesorioSku);
    const accLabel = acc ? `${acc.sku} - ${acc.name}` : item.accesorioSku;

    let garHTML = "No";
    if (item.esGarantia) {
      const rel = State.products.find(p => p.sku === item.garantiasSku);
      const relLabel = rel ? `${rel.sku} - ${rel.name}` : item.garantiasSku;
      garHTML = `Sí<br><small class="text-muted">Relacionado: ${relLabel}<br>EAN: ${item.garantiasEan}</small>`;
    }

    tableRows += `
      <tr>
        <td>${index + 1}</td>
        <td><span class="text-bold">${item.accesorioSku}</span><br><small class="text-muted">${acc ? acc.name : ''}</small></td>
        <td>${item.qty} uds</td>
        <td>${garHTML}</td>
      </tr>
    `;
  });

  modalContent.innerHTML = `
    ${headerHTML}
    <div class="table-responsive mt-3">
      <table class="table table-striped">
        <thead>
          <tr>
            <th>#</th>
            <th>Accesorio</th>
            <th>Cantidad</th>
            <th>Garantía</th>
          </tr>
        </thead>
        <tbody>
          ${tableRows}
        </tbody>
      </table>
    </div>
  `;

  modal.classList.remove("hidden");
  lucide.createIcons();
}

// REGISTRO DE EVENTOS PARA LOS NUEVOS MÓDULOS
(function registerNuevosModulosEvents() {
  // Tabs en garantías
  const btnTym = document.getElementById("btn-tab-tym");
  const btnMe = document.getElementById("btn-tab-me");
  if (btnTym && btnMe) {
    btnTym.onclick = function() {
      btnTym.classList.add("active");
      btnMe.classList.remove("active");
      document.getElementById("panel-garantia-tym").classList.add("active");
      document.getElementById("panel-garantia-me").classList.remove("active");
      const placeholder = document.getElementById("panel-garantia-placeholder");
      if (placeholder) placeholder.classList.add("hidden");
    };
    btnMe.onclick = function() {
      btnMe.classList.add("active");
      btnTym.classList.remove("active");
      document.getElementById("panel-garantia-me").classList.add("active");
      document.getElementById("panel-garantia-tym").classList.remove("active");
      const placeholder = document.getElementById("panel-garantia-placeholder");
      if (placeholder) placeholder.classList.add("hidden");
    };
  }

  // Afectación de aplica garantía
  const tymAplica = document.getElementById("garantia-tym-aplica");
  if (tymAplica) {
    tymAplica.onchange = function() {
      const condDiv = document.getElementById("garantia-tym-cond-proveedor");
      const provSelect = document.getElementById("garantia-tym-proveedor");
      if (this.checked) {
        condDiv.classList.remove("hidden");
      } else {
        condDiv.classList.add("hidden");
        if (provSelect) provSelect.checked = false;
      }
    };
  }

  const meAplica = document.getElementById("garantia-me-aplica");
  if (meAplica) {
    meAplica.onchange = function() {
      const condDiv = document.getElementById("garantia-me-cond-proveedor");
      const provSelect = document.getElementById("garantia-me-proveedor");
      if (this.checked) {
        condDiv.classList.remove("hidden");
      } else {
        condDiv.classList.add("hidden");
        if (provSelect) provSelect.checked = false;
      }
    };
  }

  // Switch de es garantía en pedidos
  const pedidoEsGarantia = document.getElementById("pedido-es-garantia");
  if (pedidoEsGarantia) {
    pedidoEsGarantia.onchange = function() {
      const condDiv = document.getElementById("pedido-cond-garantia");
      const prodSelect = document.getElementById("pedido-producto-garantia");
      const eanInput = document.getElementById("pedido-ean-garantia");
      if (this.checked) {
        condDiv.classList.remove("hidden");
        prodSelect.setAttribute("required", "required");
        eanInput.setAttribute("required", "required");
      } else {
        condDiv.classList.add("hidden");
        prodSelect.removeAttribute("required");
        prodSelect.value = "";
        eanInput.removeAttribute("required");
        eanInput.value = "";
      }
    };
  }

  // Llegó pedido en pedidos
  const pedidoLlego = document.getElementById("pedido-llego");
  if (pedidoLlego) {
    pedidoLlego.onchange = function() {
      const condDiv = document.getElementById("pedido-cond-llego");
      const dateInput = document.getElementById("pedido-fecha-llegada");
      if (this.value === "Si") {
        condDiv.classList.remove("hidden");
        dateInput.setAttribute("required", "required");
        if (!dateInput.value) {
          dateInput.value = new Date().toISOString().split("T")[0];
        }
      } else {
        condDiv.classList.add("hidden");
        dateInput.removeAttribute("required");
        dateInput.value = "";
      }
    };
  }

  // Submits
  const formTym = document.getElementById("form-garantia-tym");
  if (formTym) {
    formTym.onsubmit = function(e) {
      e.preventDefault();
      const formData = {
        fechaVenta: document.getElementById("garantia-tym-fecha-venta").value,
        fechaIngreso: document.getElementById("garantia-tym-fecha-ingreso").value,
        fechaEntrega: document.getElementById("garantia-tym-fecha-entrega").value,
        ean: document.getElementById("garantia-tym-ean").value.trim(),
        sku: document.getElementById("garantia-tym-producto").value,
        aplica: document.getElementById("garantia-tym-aplica").checked ? "Si" : "No",
        proveedor: (document.getElementById("garantia-tym-aplica").checked && document.getElementById("garantia-tym-proveedor").checked) ? "Si" : "No",
        observaciones: document.getElementById("garantia-tym-observaciones").value.trim()
      };
      saveGarantia("tym", formData, "garantia-tym-evidencia");
    };
  }

  // Botón agregar pieza defectuosa temporal
  const btnAddMePiece = document.getElementById("btn-add-garantia-me-piece");
  if (btnAddMePiece) {
    btnAddMePiece.onclick = function() {
      const select = document.getElementById("garantia-me-pieza-select");
      const sku = select.value;

      if (!sku) {
        showCustomAlert("Por favor seleccione una pieza.");
        return;
      }

      if (tempGarantiaMePieces.some(item => item.pieceSku === sku)) {
        showCustomAlert("Esta pieza ya ha sido añadida a la lista.");
        return;
      }

      const aplica = document.getElementById("garantia-me-aplica").checked ? "Si" : "No";
      const proveedor = (aplica === "Si" && document.getElementById("garantia-me-proveedor").checked) ? "Si" : "No";
      const observaciones = document.getElementById("garantia-me-observaciones").value.trim();

      tempGarantiaMePieces.push({
        pieceSku: sku,
        aplica: aplica,
        proveedor: proveedor,
        observaciones: observaciones
      });

      select.value = "";
      document.getElementById("garantia-me-aplica").checked = false;
      document.getElementById("garantia-me-proveedor").checked = false;
      document.getElementById("garantia-me-observaciones").value = "";
      document.getElementById("garantia-me-cond-proveedor").classList.add("hidden");

      renderTempGarantiaMePiecesTable();
    };
  }

  const formMe = document.getElementById("form-garantia-me");
  if (formMe) {
    formMe.onsubmit = function(e) {
      e.preventDefault();
      
      if (tempGarantiaMePieces.length === 0) {
        showCustomAlert("Por favor añada al menos una pieza con novedad a la garantía.");
        return;
      }

      const hasAplica = tempGarantiaMePieces.some(p => p.aplica === "Si");
      const hasProveedor = tempGarantiaMePieces.some(p => p.proveedor === "Si");
      const combinedObs = tempGarantiaMePieces.map(p => {
        const prod = State.products.find(pr => pr.sku === p.pieceSku);
        const name = prod ? prod.name : p.pieceSku;
        return `[${p.pieceSku} - ${name}] ${p.observaciones || "Sin observaciones"}`;
      }).join("\n");

      const formData = {
        fechaVenta: document.getElementById("garantia-me-fecha-venta").value,
        fechaIngreso: document.getElementById("garantia-me-fecha-ingreso").value,
        fechaEntrega: document.getElementById("garantia-me-fecha-entrega").value,
        ean: document.getElementById("garantia-me-ean").value.trim(),
        sku: document.getElementById("garantia-me-producto").value,
        clienteName: document.getElementById("garantia-me-cliente").value.trim(),
        clienteCedula: document.getElementById("garantia-me-cedula").value.trim(),
        clienteTelefono: document.getElementById("garantia-me-telefono").value.trim(),
        pieces: [...tempGarantiaMePieces],
        aplica: hasAplica ? "Si" : "No",
        proveedor: hasProveedor ? "Si" : "No",
        observaciones: combinedObs
      };
      saveGarantia("me", formData, "garantia-me-evidencia");
    };
  }

  // Botón agregar accesorio temporal
  const btnAddPedidoItem = document.getElementById("btn-add-pedido-item");
  if (btnAddPedidoItem) {
    btnAddPedidoItem.onclick = function() {
      const accSelect = document.getElementById("pedido-accesorio");
      const qtyInput = document.getElementById("pedido-cantidad");
      const esGar = document.getElementById("pedido-es-garantia").checked;
      const relProdSelect = document.getElementById("pedido-producto-garantia");
      const eanInput = document.getElementById("pedido-ean-garantia");

      const sku = accSelect.value;
      const qty = parseInt(qtyInput.value);

      if (!sku) {
        showCustomAlert("Por favor seleccione un accesorio.");
        return;
      }
      if (isNaN(qty) || qty <= 0) {
        showCustomAlert("Por favor ingrese una cantidad válida mayor o igual a 1.");
        return;
      }

      if (esGar) {
        if (!relProdSelect.value) {
          showCustomAlert("Por favor seleccione el producto relacionado a la garantía.");
          return;
        }
        if (!eanInput.value.trim()) {
          showCustomAlert("Por favor ingrese el EAN de la garantía.");
          return;
        }
      }

      // Add to temp list
      tempPedidoItems.push({
        accesorioSku: sku,
        qty: qty,
        esGarantia: esGar,
        garantiasSku: esGar ? relProdSelect.value : "",
        garantiasEan: esGar ? eanInput.value.trim() : ""
      });

      // Clear accessory inputs
      accSelect.value = "";
      qtyInput.value = "1";
      document.getElementById("pedido-es-garantia").checked = false;
      document.getElementById("pedido-cond-garantia").classList.add("hidden");
      relProdSelect.value = "";
      eanInput.value = "";

      renderTempPedidoItemsTable();
    };
  }

  const formPedido = document.getElementById("form-pedido-accesorios");
  if (formPedido) {
    formPedido.onsubmit = function(e) {
      e.preventDefault();
      
      if (tempPedidoItems.length === 0) {
        showCustomAlert("Por favor añada al menos un accesorio a la solicitud.");
        return;
      }

      const llego = document.getElementById("pedido-llego").value;
      const fechaLlegada = llego === "Si" ? document.getElementById("pedido-fecha-llegada").value : "";

      if (llego === "Si" && !fechaLlegada) {
        showCustomAlert("Por favor ingrese la fecha de llegada.");
        return;
      }
      
      let maxNum = 0;
      State.pedidosAccesorios.forEach(p => {
        if (p.id && p.id.startsWith("PAC-")) {
          const num = parseInt(p.id.replace("PAC-", ""));
          if (!isNaN(num) && num > maxNum) maxNum = num;
        }
      });
      const id = `PAC-${String(maxNum + 1).padStart(4, "0")}`;
      
      const record = {
        id,
        items: [...tempPedidoItems],
        llego,
        fechaLlegada
      };
      
      State.pedidosAccesorios.push(record);
      State.save();
      
      tempPedidoItems = [];
      formPedido.reset();
      document.getElementById("pedido-cond-llego").classList.add("hidden");
      
      initPedidosAccesoriosModule();
      showCustomAlert(`✅ Pedido ${id} registrado con éxito.`);
    };
  }

  // Filtro
  const filterPendientes = document.getElementById("filter-pedidos-pendientes");
  if (filterPendientes) {
    filterPendientes.onchange = function() {
      renderPedidosAccesoriosTable();
    };
  }
})();

// ==========================================================================
// MÓDULO DE GENERACIÓN DE RÓTULO DE ENVÍO
// ==========================================================================
let selectedLabelType = "T&M";

// Coordenadas relativas en porcentajes (usadas como fallback)
const FIELD_COORDINATES = {
  "T&M": {
    nombre: { left: "18.2%", top: "29.2%", width: "35.5%" },
    cc: { left: "69.1%", top: "29.2%", width: "25.0%" },
    celular: { left: "18.2%", top: "36.2%", width: "21.3%" },
    ciudad: { left: "55.4%", top: "36.2%", width: "38.7%" },
    direccion: { left: "20.9%", top: "43.3%", width: "72.8%" }
  },
  "ME": {
    nombre: { left: "14.5%", top: "28.5%", width: "79.0%" },
    cc: { left: "10.1%", top: "35.5%", width: "30.0%" },
    celular: { left: "51.1%", top: "35.5%", width: "42.0%" },
    ciudad: { left: "13.2%", top: "42.5%", width: "80.0%" },
    direccion: { left: "17.0%", top: "49.5%", width: "76.0%" }
  },
  "Energía Solar": {
    nombre: { left: "18.5%", top: "33.5%", width: "75.0%" },
    cc: { left: "10.1%", top: "39.5%", width: "35.0%" },
    celular: { left: "68.1%", top: "39.5%", width: "25.0%" },
    ciudad: { left: "16.2%", top: "44.5%", width: "75.0%" },
    direccion: { left: "20.0%", top: "49.5%", width: "70.0%" }
  }
};




function base64ToUint8Array(base64) {
  const raw = atob(base64);
  const rawLength = raw.length;
  const array = new Uint8Array(new ArrayBuffer(rawLength));
  for (let i = 0; i < rawLength; i++) {
    array[i] = raw.charCodeAt(i);
  }
  return array;
}

let currentPdfRenderTask = null;
const rotuloTemplateCache = {};
let activeTemplateReadyPromise = Promise.resolve();
let isExportingRotulo = false;

function getJsPDFConstructor() {
  return (window.jspdf && window.jspdf.jsPDF) || window.jsPDF || null;
}

function paintCachedRotuloToDom(cached, type) {
  const canvas = document.getElementById("rotulo-canvas-background");
  if (!canvas || !cached) return;
  canvas.width = cached.bitmapCanvas.width;
  canvas.height = cached.bitmapCanvas.height;
  const ctx = canvas.getContext("2d");
  ctx.clearRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(cached.bitmapCanvas, 0, 0);
  alignFieldsWithTextItems(cached.textItems, cached.pageWidth, cached.pageHeight, type);
}

function renderPdfTemplate(base64Data, type) {
  if (rotuloTemplateCache[type]) {
    paintCachedRotuloToDom(rotuloTemplateCache[type], type);
    activeTemplateReadyPromise = Promise.resolve(rotuloTemplateCache[type]);
    return activeTemplateReadyPromise;
  }

  if (currentPdfRenderTask) {
    try {
      currentPdfRenderTask.cancel();
    } catch (e) {}
    currentPdfRenderTask = null;
  }

  const pdfData = base64ToUint8Array(base64Data);
  let loadedPdfDoc = null;

  activeTemplateReadyPromise = pdfjsLib.getDocument({ data: pdfData }).promise.then(pdf => {
    loadedPdfDoc = pdf;
    return pdf.getPage(1);
  }).then(page => {
    const scale = 2.5;
    const viewport = page.getViewport({ scale: scale });
    const offCanvas = document.createElement("canvas");
    offCanvas.width = viewport.width;
    offCanvas.height = viewport.height;
    const offCtx = offCanvas.getContext("2d");

    currentPdfRenderTask = page.render({
      canvasContext: offCtx,
      viewport: viewport
    });

    return currentPdfRenderTask.promise.then(() => {
      // Actualizar dirección del remitente en el lienzo del rótulo (Calle 76 # 45A-11 Piso 4)
      const addrCoords = {
        "T&M": { x: 262.9803, y: 156.4074 },
        "ME": { x: 409.7646, y: 139.1406 },
        "Energía Solar": { x: 409.7646, y: 120.1406 }
      }[type] || { x: 262.9803, y: 156.4074 };

      const canvasX = addrCoords.x * scale;
      const canvasY = viewport.height - (addrCoords.y * scale);
      const fontPx = 13.7523 * scale;

      offCtx.save();
      offCtx.fillStyle = "#ffffff";
      offCtx.fillRect(canvasX - (2 * scale), canvasY - (11.2 * scale), 182 * scale, 12.8 * scale);
      offCtx.fillStyle = "#565656";
      offCtx.font = `600 ${fontPx}px 'Poppins', 'Century Gothic', 'Segoe UI', Arial, sans-serif`;
      offCtx.textBaseline = "alphabetic";
      offCtx.fillText("Calle 76 # 45A-11 Piso 4", canvasX, canvasY);
      offCtx.restore();

      return page.getTextContent().then(textContent => {
        const cached = {
          bitmapCanvas: offCanvas,
          textItems: textContent.items || [],
          pageWidth: page.view[2],
          pageHeight: page.view[3]
        };
        rotuloTemplateCache[type] = cached;
        return cached;
      });
    });
  }).then(cached => {
    currentPdfRenderTask = null;
    if (loadedPdfDoc) {
      try {
        loadedPdfDoc.cleanup();
        loadedPdfDoc.destroy();
      } catch (e) {}
      loadedPdfDoc = null;
    }
    if (selectedLabelType === type) {
      paintCachedRotuloToDom(cached, type);
    }
    return cached;
  }).catch(err => {
    currentPdfRenderTask = null;
    if (loadedPdfDoc) {
      try { loadedPdfDoc.destroy(); } catch (e) {}
      loadedPdfDoc = null;
    }
    if (err && err.name !== "RenderingCancelledException") {
      console.error("Error al renderizar la plantilla PDF:", err);
    }
  });

  return activeTemplateReadyPromise;
}

function applyFieldCoordinates(type) {
  const container = document.getElementById("rotulo-pdf-container");
  const wrapper = document.getElementById("rotulo-scaled-wrapper");
  if (!container || !wrapper) return;
  
  let containerWidth, containerHeight, wrapperWidth, wrapperHeight;
  
  if (type === "T&M") {
    // Rótulo pequeño T&M: alineado en la parte superior y centrado horizontalmente
    containerWidth = 612;
    containerHeight = 480;
    wrapperWidth = 550;
    wrapperHeight = 428; // 550 / 1.285 aspect ratio (conserva coordenadas internas exactas)
    container.style.justifyContent = "center";
    container.style.alignItems = "flex-start";
    container.style.paddingTop = "18px";
  } else {
    containerWidth = 792;
    containerHeight = 612;
    wrapperWidth = 723; // 25.5 cm (25.5 * 28.346)
    wrapperHeight = 439; // 15.5 cm (15.5 * 28.346)
    container.style.justifyContent = "center";
    container.style.alignItems = "center";
    container.style.paddingTop = "0px";
  }
  
  container.style.width = containerWidth + "px";
  container.style.height = containerHeight + "px";
  wrapper.style.width = wrapperWidth + "px";
  wrapper.style.height = wrapperHeight + "px";
  
  const coords = FIELD_COORDINATES[type];
  if (!coords) return;
  
  const fontSize = (wrapperWidth * 0.02) + "px";
  const fields = ["nombre", "cc", "celular", "ciudad", "direccion"];
  
  fields.forEach(field => {
    const el = document.getElementById(`rotulo-val-${field}`);
    if (el) {
      el.style.left = coords[field].left;
      el.style.top = coords[field].top;
      el.style.width = coords[field].width;
      el.style.fontSize = fontSize;
      if (field === "direccion") {
        el.style.lineHeight = "1.35";
      } else {
        el.style.lineHeight = "normal";
      }
    }
  });

  if (typeof syncRotuloPreviewScale === "function") {
    requestAnimationFrame(syncRotuloPreviewScale);
  }
}

function alignFieldsWithTextItems(items, page_width, page_height, type) {
  try {
    const wrapper = document.getElementById("rotulo-scaled-wrapper");
    if (!wrapper) return;
    const wrapperWidth = parseFloat(wrapper.style.width) || wrapper.offsetWidth;
    const wrapperHeight = parseFloat(wrapper.style.height) || wrapper.offsetHeight;
    if (!wrapperWidth || !wrapperHeight || !page_width || !page_height) return;

    const scaleX = wrapperWidth / page_width;
    const scaleY = wrapperHeight / page_height;
    const fontSize = (wrapperWidth * 0.02) + "px";

    const defaults = FIELD_COORDINATES[type];
    const fieldsFound = { nombre: false, cc: false, celular: false, ciudad: false, direccion: false };

    (items || []).forEach(item => {
      const str = (item.str || "").trim().toUpperCase();
      const pdfX = item.transform[4];
      const pdfY = item.transform[5];
      const htmlX = pdfX * scaleX;
      const htmlY = (page_height - pdfY) * scaleY;

      const topPos = (htmlY - (wrapperWidth * 0.02 * 0.9)) + "px";
      const spacing = 8;

      if (str.includes("NOMBRE")) {
        const labelWidthHtml = item.width * scaleX;
        const valEl = document.getElementById("rotulo-val-nombre");
        if (valEl) {
          valEl.style.left = (htmlX + labelWidthHtml + spacing) + "px";
          valEl.style.top = topPos;
          valEl.style.width = (type === "T&M" ? (wrapperWidth * 0.38) : (wrapperWidth * 0.77)) + "px";
          valEl.style.fontSize = fontSize;
          fieldsFound.nombre = true;
        }
      }
      else if (str === "CC:" || str === "CC" || str === "C.C." || str === "C.C" || str === "C.C:") {
        const labelWidthHtml = item.width * scaleX;
        const valEl = document.getElementById("rotulo-val-cc");
        if (valEl) {
          valEl.style.left = (htmlX + labelWidthHtml + spacing) + "px";
          valEl.style.top = topPos;
          valEl.style.width = (wrapperWidth * 0.32) + "px";
          valEl.style.fontSize = fontSize;
          fieldsFound.cc = true;
        }
      }
      else if (str.includes("CELULAR") || str.includes("CEL:")) {
        const labelWidthHtml = item.width * scaleX;
        const valEl = document.getElementById("rotulo-val-celular");
        if (valEl) {
          valEl.style.left = (htmlX + labelWidthHtml + spacing) + "px";
          valEl.style.top = topPos;
          valEl.style.width = (type === "T&M" ? (wrapperWidth * 0.21) : (wrapperWidth * 0.42)) + "px";
          valEl.style.fontSize = fontSize;
          fieldsFound.celular = true;
        }
      }
      else if (str.includes("CIUDAD") || str.includes("CIU:")) {
        const labelWidthHtml = item.width * scaleX;
        const valEl = document.getElementById("rotulo-val-ciudad");
        if (valEl) {
          valEl.style.left = (htmlX + labelWidthHtml + spacing) + "px";
          valEl.style.top = topPos;
          valEl.style.width = (type === "T&M" ? (wrapperWidth * 0.39) : (wrapperWidth * 0.80)) + "px";
          valEl.style.fontSize = fontSize;
          fieldsFound.ciudad = true;
        }
      }
      else if (str.includes("DIRECC")) {
        const labelWidthHtml = item.width * scaleX;
        const valEl = document.getElementById("rotulo-val-direccion");
        if (valEl) {
          valEl.style.left = (htmlX + labelWidthHtml + spacing) + "px";
          valEl.style.top = topPos;
          valEl.style.width = (type === "T&M" ? (wrapperWidth * 0.74) : (wrapperWidth * 0.76)) + "px";
          valEl.style.fontSize = fontSize;
          fieldsFound.direccion = true;
        }
      }
    });

    const fields = ["nombre", "cc", "celular", "ciudad", "direccion"];
    fields.forEach(field => {
      if (!fieldsFound[field] && defaults && defaults[field]) {
        const valEl = document.getElementById(`rotulo-val-${field}`);
        if (valEl) {
          valEl.style.left = (parseFloat(defaults[field].left) / 100 * wrapperWidth) + "px";
          valEl.style.top = (parseFloat(defaults[field].top) / 100 * wrapperHeight) + "px";
          valEl.style.width = (parseFloat(defaults[field].width) / 100 * wrapperWidth) + "px";
          valEl.style.fontSize = fontSize;
        }
      }
    });
  } catch (err) {
    console.error("Error aligning fields dynamically:", err);
  }
}

function setRotuloTypeUI(type) {
  selectedLabelType = type;
  const btnTym = document.getElementById("btn-select-label-tym");
  const btnMe = document.getElementById("btn-select-label-me");
  const btnEnergia = document.getElementById("btn-select-label-energia");
  const badge = document.getElementById("preview-badge-type");
  const meExtra = document.getElementById("rotulo-me-extra-fields");

  if (btnTym) {
    const active = type === "T&M";
    btnTym.classList.toggle("active", active);
    btnTym.classList.toggle("btn-primary", active);
    btnTym.classList.toggle("btn-outline-primary", !active);
  }
  if (btnMe) {
    const active = type === "ME";
    btnMe.classList.toggle("active", active);
    btnMe.classList.toggle("btn-secondary", active);
    btnMe.classList.toggle("btn-outline-secondary", !active);
  }
  if (btnEnergia) {
    const active = type === "Energía Solar";
    btnEnergia.classList.toggle("active", active);
    btnEnergia.classList.toggle("btn-secondary", active);
    btnEnergia.classList.toggle("btn-outline-secondary", !active);
  }

  if (badge) {
    badge.textContent = type;
    badge.className = type === "T&M"
      ? "badge badge-success"
      : (type === "ME" ? "badge badge-teal" : "badge badge-warning");
  }

  if (meExtra) {
    meExtra.classList.toggle("hidden", type !== "ME");
  }

  applyFieldCoordinates(type);
  const tplB64 = type === "ME"
    ? ROTULO_TEMPLATE_ME_B64
    : (type === "Energía Solar" ? ROTULO_TEMPLATE_ENERGIA_B64 : ROTULO_TEMPLATE_TYM_B64);
  renderPdfTemplate(tplB64, type);
  updateRotuloPreview();
  checkRotuloFormValidity();
}

function populateRotuloDynamicOptions() {
  const prodSelect = document.getElementById("rotulo-me-producto");
  if (prodSelect) {
    const prevVal = prodSelect.value;
    prodSelect.innerHTML = '<option value="">Seleccione un producto ME / Accesorios ME</option>';
    const sortedMeProducts = State.products
      .filter(p => p.category === "ME" || p.category === "Accesorios ME")
      .sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
    sortedMeProducts.forEach(p => {
      const opt = document.createElement("option");
      opt.value = p.sku;
      opt.textContent = p.name;
      prodSelect.appendChild(opt);
    });
    if (prevVal && prodSelect.querySelector(`option[value="${prevVal}"]`)) {
      prodSelect.value = prevVal;
    }
  }

  const transSelect = document.getElementById("rotulo-me-transportadora");
  if (transSelect) {
    const prevTrans = transSelect.value;
    transSelect.innerHTML = '<option value="">Seleccione...</option>';
    State.carriers.forEach(c => {
      const opt = document.createElement("option");
      opt.value = c;
      opt.textContent = c;
      transSelect.appendChild(opt);
    });
    if (prevTrans && transSelect.querySelector(`option[value="${prevTrans}"]`)) {
      transSelect.value = prevTrans;
    }
  }

  const deptoSelect = document.getElementById("rotulo-departamento");
  if (deptoSelect && typeof COLOMBIA_DATA !== "undefined" && deptoSelect.options.length <= 1) {
    Object.keys(COLOMBIA_DATA).sort().forEach(depto => {
      const opt = document.createElement("option");
      opt.value = depto;
      opt.textContent = depto;
      deptoSelect.appendChild(opt);
    });
  }
}

function resetRotuloFormFields(keepLabelType = true) {
  const form = document.getElementById("form-rotulo-envio");
  if (form) form.reset();

  const ciudadSelect = document.getElementById("rotulo-ciudad");
  if (ciudadSelect) {
    ciudadSelect.innerHTML = '<option value="">Depto. primero</option>';
    ciudadSelect.disabled = true;
  }

  const serialSelect = document.getElementById("rotulo-me-serial");
  if (serialSelect) {
    serialSelect.innerHTML = '<option value="">Seleccione producto primero</option>';
    serialSelect.disabled = true;
  }

  const targetType = keepLabelType ? (selectedLabelType || "T&M") : "T&M";
  setRotuloTypeUI(targetType);
}

function initRotulosModule() {
  const form = document.getElementById("form-rotulo-envio");
  if (!form) return;

  populateRotuloDynamicOptions();

  if (!form.dataset.rotuloBound) {
    form.dataset.rotuloBound = "true";

    const ccInput = document.getElementById("rotulo-cc");
    const celularInput = document.getElementById("rotulo-celular");
    if (ccInput) attachIdCardInputFormat(ccInput);
    if (celularInput) attachPhoneInputFormat(celularInput);

    const inputs = form.querySelectorAll("input, select");
    inputs.forEach(input => {
      const syncInput = function() {
        if (this.tagName === "INPUT" && this.type !== "email" && this.id !== "rotulo-cc" && this.id !== "rotulo-celular") {
          const start = this.selectionStart;
          const end = this.selectionEnd;
          this.value = this.value.toUpperCase();
          if (typeof start === "number" && typeof end === "number") {
            try { this.setSelectionRange(start, end); } catch (e) {}
          }
        }
        updateRotuloPreview();
        checkRotuloFormValidity();
      };
      input.addEventListener("input", syncInput);
      input.addEventListener("change", syncInput);
    });

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      exportarRotuloPDF();
    });

    const deptoSelect = document.getElementById("rotulo-departamento");
    const ciudadSelect = document.getElementById("rotulo-ciudad");
    if (deptoSelect && ciudadSelect) {
      deptoSelect.addEventListener("change", function() {
        ciudadSelect.innerHTML = '<option value="">Seleccione ciudad...</option>';
        if (this.value && typeof COLOMBIA_DATA !== "undefined" && COLOMBIA_DATA[this.value]) {
          ciudadSelect.disabled = false;
          const ciudades = [...COLOMBIA_DATA[this.value]].sort();
          ciudades.forEach(c => {
            const opt = document.createElement("option");
            opt.value = c;
            opt.textContent = c;
            ciudadSelect.appendChild(opt);
          });
        } else {
          ciudadSelect.innerHTML = '<option value="">Depto. primero</option>';
          ciudadSelect.disabled = true;
        }
        updateRotuloPreview();
        checkRotuloFormValidity();
      });
      ciudadSelect.addEventListener("change", function() {
        updateRotuloPreview();
        checkRotuloFormValidity();
      });
    }

    const prodSelect = document.getElementById("rotulo-me-producto");
    const serialSelect = document.getElementById("rotulo-me-serial");
    const transSelect = document.getElementById("rotulo-me-transportadora");

    if (prodSelect && serialSelect) {
      prodSelect.addEventListener("change", function() {
        serialSelect.innerHTML = '<option value="">Seleccione...</option>';
        const selectedSku = this.value;
        if (selectedSku) {
          const product = State.products.find(p => p.sku === selectedSku);
          if (product && product.category === "Accesorios ME") {
            serialSelect.disabled = true;
            const opt = document.createElement("option");
            opt.value = "N/A";
            opt.textContent = "NO APLICA";
            serialSelect.appendChild(opt);
            serialSelect.value = "N/A";
          } else {
            serialSelect.disabled = false;
            const allSerials = getCreatedSerialsForSku(selectedSku);
            allSerials.forEach(s => {
              const opt = document.createElement("option");
              opt.value = s;
              opt.textContent = s;
              serialSelect.appendChild(opt);
            });
          }
        } else {
          serialSelect.disabled = true;
        }
        checkRotuloFormValidity();
      });

      serialSelect.addEventListener("change", checkRotuloFormValidity);
      serialSelect.addEventListener("mousedown", function(e) {
        const selectedSku = prodSelect.value;
        const product = State.products.find(p => p.sku === selectedSku);
        if (product && product.category !== "Accesorios ME") {
          e.preventDefault();
          openRotuloSerialModal(selectedSku);
        }
      });
      serialSelect.addEventListener("keydown", function(e) {
        const selectedSku = prodSelect.value;
        const product = State.products.find(p => p.sku === selectedSku);
        if (product && product.category !== "Accesorios ME") {
          if (e.key === " " || e.key === "Enter" || e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            openRotuloSerialModal(selectedSku);
          }
        }
      });
    }

    if (transSelect) {
      transSelect.addEventListener("change", checkRotuloFormValidity);
    }

    const btnTym = document.getElementById("btn-select-label-tym");
    const btnMe = document.getElementById("btn-select-label-me");
    const btnEnergia = document.getElementById("btn-select-label-energia");
    const btnExportar = document.getElementById("btn-exportar-rotulo-pdf");

    if (btnTym) btnTym.addEventListener("click", () => setRotuloTypeUI("T&M"));
    if (btnMe) btnMe.addEventListener("click", () => setRotuloTypeUI("ME"));
    if (btnEnergia) btnEnergia.addEventListener("click", () => setRotuloTypeUI("Energía Solar"));
    if (btnExportar) {
      btnExportar.addEventListener("click", (e) => {
        e.preventDefault();
        e.stopPropagation();
        exportarRotuloPDF();
      });
    }
  }

  resetRotuloFormFields(false);
}

function updateRotuloPreview() {
  const nombre = document.getElementById("rotulo-nombre").value.trim().toUpperCase() || "-";
  const cc = document.getElementById("rotulo-cc").value.trim().toUpperCase() || "-";
  const celular = document.getElementById("rotulo-celular").value.trim().toUpperCase() || "-";
  const depto = document.getElementById("rotulo-departamento").value.trim().toUpperCase();
  const ciudadVal = document.getElementById("rotulo-ciudad").value.trim().toUpperCase();
  const ciudad = (ciudadVal && depto) ? `${ciudadVal} - ${depto}` : "-";
  const direccion = document.getElementById("rotulo-direccion").value.trim().toUpperCase() || "-";

  document.getElementById("rotulo-val-nombre").textContent = nombre;
  document.getElementById("rotulo-val-cc").textContent = cc;
  document.getElementById("rotulo-val-celular").textContent = celular;
  document.getElementById("rotulo-val-ciudad").textContent = ciudad;
  document.getElementById("rotulo-val-direccion").textContent = direccion;
}

function checkRotuloFormValidity() {
  const btnExportar = document.getElementById("btn-exportar-rotulo-pdf");
  if (!btnExportar) return;
  // Mantener el botón siempre clickeable (salvo mientras exporta) para mostrar validación clara si falta algún campo
  btnExportar.disabled = Boolean(isExportingRotulo);
}

function downloadJsPdfBlob(pdf, filename) {
  try {
    const blob = pdf.output("blob");
    if (blob && typeof URL !== "undefined" && typeof URL.createObjectURL === "function") {
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = blobUrl;
      a.download = filename;
      a.rel = "noopener";
      a.style.display = "none";
      document.body.appendChild(a);
      a.click();
      setTimeout(() => {
        try { document.body.removeChild(a); } catch (e) {}
        try { URL.revokeObjectURL(blobUrl); } catch (e) {}
      }, 2000);
      return;
    }
  } catch (e) {
    console.warn("Fallback a pdf.save():", e);
  }
  pdf.save(filename);
}

function drawRotuloFieldText(ctx, text, x, y, maxWidth, fontPx, maxLines) {
  if (!text || text === "-") return;
  ctx.save();
  ctx.font = `600 ${fontPx}px 'Poppins', 'Segoe UI', Arial, sans-serif`;
  ctx.fillStyle = "#1e293b";
  ctx.textBaseline = "top";

  const truncateOneLine = (str) => {
    if (ctx.measureText(str).width <= maxWidth) return str;
    let out = str;
    while (out.length > 1 && ctx.measureText(out + "...").width > maxWidth) {
      out = out.slice(0, -1);
    }
    return out + "...";
  };

  if (maxLines <= 1) {
    ctx.fillText(truncateOneLine(text), x, y + fontPx * 0.12);
    ctx.restore();
    return;
  }

  // Envoltura hasta maxLines líneas (ej. Dirección con line-height 1.35)
  const words = text.split(/\s+/).filter(Boolean);
  const lines = [];
  let current = "";

  const pushToken = (token) => {
    const candidate = current ? `${current} ${token}` : token;
    if (ctx.measureText(candidate).width <= maxWidth) {
      current = candidate;
      return;
    }
    if (current) {
      lines.push(current);
      current = "";
    }
    if (ctx.measureText(token).width <= maxWidth) {
      current = token;
    } else {
      let chunk = "";
      for (let i = 0; i < token.length; i++) {
        const nextChunk = chunk + token[i];
        if (ctx.measureText(nextChunk).width > maxWidth && chunk) {
          lines.push(chunk);
          chunk = token[i];
        } else {
          chunk = nextChunk;
        }
      }
      current = chunk;
    }
  };

  words.forEach(pushToken);
  if (current) lines.push(current);

  const lineStep = fontPx * 1.35;
  const visibleLines = lines.slice(0, maxLines);
  if (lines.length > maxLines && visibleLines.length > 0) {
    visibleLines[maxLines - 1] = truncateOneLine(visibleLines[maxLines - 1] + "...");
  }

  visibleLines.forEach((ln, idx) => {
    ctx.fillText(ln, x, y + (fontPx * 0.12) + (idx * lineStep));
  });
  ctx.restore();
}

async function exportarRotuloPDF() {
  if (isExportingRotulo) return;

  const btnExportar = document.getElementById("btn-exportar-rotulo-pdf");

  try {
    const nombreEl = document.getElementById("rotulo-nombre");
    const ccEl = document.getElementById("rotulo-cc");
    const celularEl = document.getElementById("rotulo-celular");
    const deptoEl = document.getElementById("rotulo-departamento");
    const ciudadEl = document.getElementById("rotulo-ciudad");
    const direccionEl = document.getElementById("rotulo-direccion");

    const nombre = (nombreEl?.value || "").trim().toUpperCase();
    const cc = (ccEl?.value || "").trim().toUpperCase();
    const celularRaw = (celularEl?.value || "").trim();
    const celular = celularRaw.replace(/\D/g, "");
    const depto = (deptoEl?.value || "").trim().toUpperCase();
    const ciudadVal = (ciudadEl?.value || "").trim().toUpperCase();
    const direccion = (direccionEl?.value || "").trim().toUpperCase();
    const tipo = selectedLabelType || "T&M";

    if (!nombre) {
      showCustomAlert("⚠️ Ingrese el nombre del destinatario para exportar el rótulo.", "warning");
      nombreEl?.focus();
      return;
    }
    if (!cc) {
      showCustomAlert("⚠️ Ingrese la Cédula / CC del destinatario.", "warning");
      ccEl?.focus();
      return;
    }
    if (celular.length < 7 || celular.length > 12) {
      showCustomAlert("⚠️ Ingrese un número de celular válido (entre 7 y 12 dígitos).", "warning");
      celularEl?.focus();
      return;
    }
    if (!depto) {
      showCustomAlert("⚠️ Seleccione el Departamento de destino.", "warning");
      deptoEl?.focus();
      return;
    }
    if (!ciudadVal) {
      showCustomAlert("⚠️ Seleccione la Ciudad de destino.", "warning");
      ciudadEl?.focus();
      return;
    }
    if (!direccion) {
      showCustomAlert("⚠️ Ingrese la dirección completa de entrega.", "warning");
      direccionEl?.focus();
      return;
    }

    let meSku = "", meProdName = "", meSerial = "", meCarrier = "";
    if (tipo === "ME") {
      const prodEl = document.getElementById("rotulo-me-producto");
      const serialEl = document.getElementById("rotulo-me-serial");
      const transEl = document.getElementById("rotulo-me-transportadora");
      meSku = prodEl?.value || "";
      meSerial = serialEl?.value || "";
      meCarrier = transEl?.value || "";
      if (!meSku) {
        showCustomAlert("⚠️ Seleccione el Producto ME / Accesorio ME para el rótulo.", "warning");
        prodEl?.focus();
        return;
      }
      if (!meSerial) {
        showCustomAlert("⚠️ Seleccione el Serial Único del producto ME.", "warning");
        serialEl?.focus();
        return;
      }
      if (!meCarrier) {
        showCustomAlert("⚠️ Seleccione la Transportadora para el envío ME.", "warning");
        transEl?.focus();
        return;
      }
      const prodObj = (State.products || []).find(p => p.sku === meSku);
      meProdName = prodObj ? prodObj.name : "";
    }

    const ciudad = `${ciudadVal} - ${depto}`;
    const safeTipo = tipo.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "TYM";
    const safeNombre = nombre.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40) || "DESTINATARIO";
    const filename = `Rotulo_${safeTipo}_${safeNombre}_${Date.now()}.pdf`;

    if (!Array.isArray(State.rotulos)) State.rotulos = [];
    let maxRotNum = State.rotulos.length;
    State.rotulos.forEach(r => {
      if (r && typeof r.id === "string" && r.id.startsWith("ROT-")) {
        const n = parseInt(r.id.slice(4), 10);
        if (!isNaN(n) && n > maxRotNum) maxRotNum = n;
      }
    });
    const folio = `ROT-${String(maxRotNum + 1).padStart(4, '0')}`;
    const fechaStr = new Date().toISOString().split('T')[0];

    const nuevoRotulo = {
      id: folio,
      date: fechaStr,
      docType: "Rotulo",
      labelType: tipo,
      name: nombre,
      cc: cc,
      phone: celular,
      city: ciudad,
      address: direccion
    };

    if (tipo === "ME") {
      nuevoRotulo.sku = meSku;
      nuevoRotulo.prodName = meProdName;
      nuevoRotulo.serial = meSerial;
      nuevoRotulo.carrier = meCarrier;
    }

    isExportingRotulo = true;
    if (btnExportar) {
      btnExportar.disabled = true;
      btnExportar.innerHTML = `<svg class="spin" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg> Generando...`;
    }

    // Asegurar que la plantilla en caché esté lista (con reintento y timeout seguro)
    if (!rotuloTemplateCache[tipo]) {
      const waitWithTimeout = (prom, ms = 6000) => Promise.race([
        prom,
        new Promise(resolve => setTimeout(resolve, ms))
      ]);
      await waitWithTimeout(activeTemplateReadyPromise, 6000);
      if (!rotuloTemplateCache[tipo] && typeof pdfjsLib !== "undefined") {
        const tplB64 = tipo === "ME"
          ? (typeof ROTULO_TEMPLATE_ME_B64 !== "undefined" ? ROTULO_TEMPLATE_ME_B64 : "")
          : (tipo === "Energía Solar"
              ? (typeof ROTULO_TEMPLATE_ENERGIA_B64 !== "undefined" ? ROTULO_TEMPLATE_ENERGIA_B64 : "")
              : (typeof ROTULO_TEMPLATE_TYM_B64 !== "undefined" ? ROTULO_TEMPLATE_TYM_B64 : ""));
        if (tplB64) {
          await waitWithTimeout(renderPdfTemplate(tplB64, tipo), 6000);
        }
      }
    }

    const JsPDFCtor = getJsPDFConstructor();
    const isTym = tipo === "T&M";
    const format = 'letter';
    const orientation = isTym ? 'portrait' : 'landscape';

    if (JsPDFCtor) {
      const wrapperW = isTym ? 550 : 723;
      const wrapperH = isTym ? 428 : 439;
      const containerW = isTym ? wrapperW : 792;
      const containerH = isTym ? wrapperH : 612;
      const offsetX = isTym ? 0 : (containerW - wrapperW) / 2;
      const offsetY = isTym ? 0 : (containerH - wrapperH) / 2;
      const exportScale = 2.4;

      const exportCanvas = document.createElement("canvas");
      exportCanvas.width = Math.round(containerW * exportScale);
      exportCanvas.height = Math.round(containerH * exportScale);
      const eCtx = exportCanvas.getContext("2d");

      eCtx.fillStyle = "#ffffff";
      eCtx.fillRect(0, 0, exportCanvas.width, exportCanvas.height);

      const bgSource = (rotuloTemplateCache[tipo] && rotuloTemplateCache[tipo].bitmapCanvas)
        || document.getElementById("rotulo-canvas-background");

      if (bgSource && bgSource.width > 0 && bgSource.height > 0) {
        eCtx.drawImage(
          bgSource,
          offsetX * exportScale,
          offsetY * exportScale,
          wrapperW * exportScale,
          wrapperH * exportScale
        );
      }

      const parseCoordPx = (valStr, refSize, fallbackVal) => {
        if (!valStr) return fallbackVal;
        const num = parseFloat(valStr);
        if (isNaN(num)) return fallbackVal;
        return String(valStr).includes("%") ? (num / 100) * refSize : num;
      };

      const fieldValues = { nombre, cc, celular, ciudad, direccion };
      const defaults = FIELD_COORDINATES[tipo] || FIELD_COORDINATES["T&M"];
      ["nombre", "cc", "celular", "ciudad", "direccion"].forEach(field => {
        const el = document.getElementById(`rotulo-val-${field}`);
        if (!el) return;
        const defCoord = defaults[field] || { left: "15%", top: "30%", width: "50%" };
        const leftPx = parseCoordPx(el.style.left, wrapperW, parseCoordPx(defCoord.left, wrapperW, 0));
        const topPx = parseCoordPx(el.style.top, wrapperH, parseCoordPx(defCoord.top, wrapperH, 0));
        const widthPx = parseCoordPx(el.style.width, wrapperW, parseCoordPx(defCoord.width, wrapperW, wrapperW * 0.5));
        const fontSizePx = parseFloat(el.style.fontSize) || (wrapperW * 0.02);

        drawRotuloFieldText(
          eCtx,
          fieldValues[field],
          (offsetX + leftPx) * exportScale,
          (offsetY + topPx) * exportScale,
          widthPx * exportScale,
          fontSizePx * exportScale,
          field === "direccion" ? 2 : 1
        );
      });

      const jpegDataUrl = exportCanvas.toDataURL("image/jpeg", 0.94);
      exportCanvas.width = 0;
      exportCanvas.height = 0;

      const pdf = new JsPDFCtor({
        unit: "in",
        format: format,
        orientation: orientation,
        compress: true
      });
      const pageW = pdf.internal.pageSize.getWidth();
      const pageH = pdf.internal.pageSize.getHeight();

      if (isTym) {
        // Rótulo T&M (más pequeño): alineado en la parte superior y centrado horizontalmente en hoja Carta
        const labelWIn = 5.73;
        const labelHIn = Number((labelWIn * (wrapperH / wrapperW)).toFixed(4));
        const xIn = Number(((pageW - labelWIn) / 2).toFixed(4));
        const yIn = 0.25;
        pdf.addImage(jpegDataUrl, "JPEG", xIn, yIn, labelWIn, labelHIn, undefined, "FAST");
      } else {
        pdf.addImage(jpegDataUrl, "JPEG", 0, 0, pageW, pageH, undefined, "FAST");
      }
      downloadJsPdfBlob(pdf, filename);
    } else if (typeof html2pdf !== "undefined") {
      const container = document.getElementById("rotulo-pdf-container");
      const wrapper = document.getElementById("rotulo-scaled-wrapper");
      const sourceEl = isTym ? (wrapper || container) : container;
      const prevTransform = container ? container.style.transform : "";
      if (container) container.style.transform = "none";
      try {
        const marginOpt = isTym ? [0.25, 1.385, 0, 1.385] : 0;
        await html2pdf().from(sourceEl).set({
          margin: marginOpt,
          filename: filename,
          image: { type: 'jpeg', quality: 0.95 },
          html2canvas: { scale: 1.5, useCORS: true, logging: false, allowTaint: false },
          jsPDF: { unit: 'in', format: format, orientation: orientation }
        }).save();
      } finally {
        if (container) container.style.transform = prevTransform;
      }
    } else {
      throw new Error("No se cargó la librería de generación de PDF. Recargue la página e intente de nuevo.");
    }

    State.rotulos.push(nuevoRotulo);
    State.save(['rotulos']);

    const docsMod = document.getElementById("module-documentos");
    if (docsMod && !docsMod.classList.contains("hidden")) {
      renderDocumentsHistory();
    }

    resetRotuloFormFields(true);
    showCustomAlert(`Rótulo exportado con éxito. Folio registrado: ${folio}`, "success");
  } catch (err) {
    console.error("Error al exportar rótulo PDF:", err);
    showCustomAlert("Hubo un error al generar el PDF del rótulo: " + (err && err.message ? err.message : "Error inesperado."), "error");
  } finally {
    isExportingRotulo = false;
    if (btnExportar) {
      btnExportar.disabled = false;
      btnExportar.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="8 17 12 21 16 17"/><line x1="12" y1="12" x2="12" y2="21"/><path d="M20.88 18.09A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.29"/></svg> Exportar en PDF`;
    }
    checkRotuloFormValidity();
  }
}

// --- CARGAR PANTALLA INICIAL ---
window.onload = function() {
  // Migración para pedidos de accesorios antiguos
  if (State.pedidosAccesorios && State.pedidosAccesorios.length > 0) {
    let migrated = false;
    State.pedidosAccesorios.forEach(ped => {
      if (!ped.items) {
        ped.items = [{
          accesorioSku: ped.accesorioSku || "",
          qty: 1,
          esGarantia: ped.esGarantia || false,
          garantiasSku: ped.garantiasSku || "",
          garantiasEan: ped.garantiasEan || ""
        }];
        delete ped.accesorioSku;
        delete ped.esGarantia;
        delete ped.garantiasSku;
        delete ped.garantiasEan;
        migrated = true;
      }
    });
    if (migrated) {
      State.save();
    }
  }

  // Migración para garantías antiguas con una sola pieza con novedad o piezas en formato antiguo
  if (State.garantias && State.garantias.length > 0) {
    let migrated = false;
    State.garantias.forEach(gar => {
      if (gar.type === "me") {
        // First case: gar.pieces does not exist but we have piezaNovedad
        if (!gar.pieces) {
          const legacySku = gar.piezaNovedad || "";
          gar.pieces = [
            {
              pieceSku: legacySku,
              aplica: gar.aplica || "Si",
              proveedor: gar.proveedor || "No",
              observaciones: gar.observaciones || ""
            }
          ];
          delete gar.piezaNovedad;
          migrated = true;
        } else {
          // Second case: gar.pieces is an array, check if elements are strings
          let updatedPieces = false;
          const newPieces = gar.pieces.map(item => {
            if (typeof item === "string") {
              updatedPieces = true;
              return {
                pieceSku: item,
                aplica: gar.aplica || "Si",
                proveedor: gar.proveedor || "No",
                observaciones: gar.observaciones || ""
              };
            }
            return item;
          });
          if (updatedPieces) {
            gar.pieces = newPieces;
            migrated = true;
          }
        }
        
        // Ensure global properties exist on the record
        if (gar.pieces.length > 0) {
          const hasAplica = gar.pieces.some(p => p.aplica === "Si");
          const hasProveedor = gar.pieces.some(p => p.proveedor === "Si");
          const combinedObs = gar.pieces.map(p => {
            const prod = State.products.find(pr => pr.sku === p.pieceSku);
            const name = prod ? prod.name : p.pieceSku;
            return `[${p.pieceSku} - ${name}] ${p.observaciones || "Sin observaciones"}`;
          }).join("\n");
          
          if (gar.aplica !== (hasAplica ? "Si" : "No") || 
              gar.proveedor !== (hasProveedor ? "Si" : "No") ||
              gar.observaciones !== combinedObs) {
            gar.aplica = hasAplica ? "Si" : "No";
            gar.proveedor = hasProveedor ? "Si" : "No";
            gar.observaciones = combinedObs;
            migrated = true;
          }
        }
      }
    });
    if (migrated) {
      State.save();
    }
  }

  // Eliminar RES-0001 por solicitud del usuario si existe en la base de datos local
  if (State.reservas && State.reservas.length > 0) {
    const originalLength = State.reservas.length;
    State.reservas = State.reservas.filter((d, idx) => {
      const id = d.id || `RES-${String(idx + 1).padStart(4, "0")}`;
      return id !== "RES-0001";
    });
    if (State.reservas.length !== originalLength) {
      State.save();
    }
  }

  if (State.activeUser) {
    if (!_initialAppRendered) {
      showApp();
    }
  } else {
    showLogin();
    refreshIconsIn(document.getElementById("login-container"));
  }
};
// Lógica inicial de PDF Exportación (sin cambios)
const btnExportar = document.getElementById("btn-exportar-doc");
if (btnExportar) {
  btnExportar.addEventListener("click", () => {
    // ... logic ...
  });
}

// --- LÓGICA DE SERIALES (ME) ---
let serialsModalCallback = null;
let serialsTargetQty = 0;
let serialsCurrentProduct = null;

function buildBaseSerialsIndex() {
  return buildInventorySnapshot().serials;
}

function getAvailableSerials(sku, warehouse) {
  const cleanSku = String(sku || "").trim();
  const cleanWh = String(warehouse || "").trim();
  if (!cleanSku || !cleanWh) return [];
  const baseIndex = buildBaseSerialsIndex();

  let whMap = baseIndex[cleanSku];
  if (!whMap) {
    const skuUp = cleanSku.toUpperCase();
    const matchedSkuKey = Object.keys(baseIndex).find(k => k.toUpperCase() === skuUp);
    if (matchedSkuKey) whMap = baseIndex[matchedSkuKey];
  }
  if (!whMap) return [];

  let baseSet = whMap[cleanWh];
  if (!baseSet) {
    const whLow = cleanWh.toLowerCase();
    const matchedWhKey = Object.keys(whMap).find(k => k.toLowerCase() === whLow);
    if (matchedWhKey) baseSet = whMap[matchedWhKey];
  }
  if (!baseSet || baseSet.size === 0) return [];

  const availableByUpper = new Map();
  baseSet.forEach(s => {
    const sc = String(s || "").trim();
    if (sc) availableByUpper.set(sc.toUpperCase(), sc);
  });

  const cleanSkuUp = cleanSku.toUpperCase();
  const cleanWhLow = cleanWh.toLowerCase();

  // Restar items ya añadidos en sesión activa
  currentExitItems.forEach(item => {
    if (
      String(item.warehouse || "").trim().toLowerCase() === cleanWhLow &&
      String(item.sku || "").trim().toUpperCase() === cleanSkuUp &&
      item.serials
    ) {
      item.serials.forEach(s => availableByUpper.delete(String(s || "").trim().toUpperCase()));
    }
  });
  const transferOrigEl = document.getElementById("transfer-origin-wh");
  const transferOrigWhLow = transferOrigEl ? String(transferOrigEl.value || "").trim().toLowerCase() : "";
  currentTransferItems.forEach(item => {
    if (
      transferOrigWhLow === cleanWhLow &&
      String(item.sku || "").trim().toUpperCase() === cleanSkuUp &&
      item.serials
    ) {
      item.serials.forEach(s => availableByUpper.delete(String(s || "").trim().toUpperCase()));
    }
  });

  return Array.from(availableByUpper.values());
}

function openAssignSerialsModal(p, qty, callback, existingSerials = []) {
  serialsCurrentProduct = p;
  serialsTargetQty = qty;
  serialsModalCallback = callback;
  
  document.getElementById("assign-serials-req-qty").textContent = qty;
  document.getElementById("assign-serials-sku").textContent = p.sku;
  document.getElementById("assign-serials-target").textContent = qty;
  
  let initialValue = existingSerials && existingSerials.length > 0 ? existingSerials.join("\n") + "\n" : "";
  document.getElementById("assign-serials-manual").value = initialValue;
  document.getElementById("assign-serials-count").textContent = existingSerials && existingSerials.length ? existingSerials.length : "0";
  document.getElementById("assign-serials-excel").value = "";
  
  document.getElementById("modal-assign-serials").classList.remove("hidden");
}

document.getElementById("btn-close-assign-serials").onclick = () => {
  document.getElementById("modal-assign-serials").classList.add("hidden");
};

function processAssignSerials() {
  const manual = document.getElementById("assign-serials-manual").value;
  let serials = [];
  if (manual.trim()) {
    serials = manual.split(/[\n,]+/).map(s => s.trim()).filter(s => s);
  }
  
  const fileInput = document.getElementById("assign-serials-excel");
  if (fileInput.files.length > 0) {
    const file = fileInput.files[0];
    const reader = new FileReader();
    reader.onload = function(e) {
      const data = new Uint8Array(e.target.result);
      const workbook = XLSX.read(data, {type: 'array'});
      const firstSheet = workbook.Sheets[workbook.SheetNames[0]];
      const rows = XLSX.utils.sheet_to_json(firstSheet, {header: 1});
      rows.forEach(row => {
        if (row[0] && String(row[0]).trim()) {
          serials.push(String(row[0]).trim());
        }
      });
      finalizeAssignSerials(serials);
    };
    reader.readAsArrayBuffer(file);
  } else {
    finalizeAssignSerials(serials);
  }
}

function finalizeAssignSerials(serials) {
  const uniqueSerials = [...new Set(serials)];
  if (uniqueSerials.length !== serialsTargetQty) {
    showCustomAlert(`Debe asignar exactamente ${serialsTargetQty} seriales únicos. Ha proveído ${uniqueSerials.length}.`);
    return;
  }
  document.getElementById("modal-assign-serials").classList.add("hidden");
  if (serialsModalCallback) serialsModalCallback(uniqueSerials);
}

document.getElementById("btn-confirm-assign-serials").onclick = processAssignSerials;
document.getElementById("assign-serials-manual").addEventListener("input", function() {
  const manual = this.value;
  const serials = manual.split(/[\n,]+/).map(s => s.trim()).filter(s => s);
  const unique = [...new Set(serials)];
  document.getElementById("assign-serials-count").textContent = unique.length;
});

// SELECT SERIALS MODAL
let availableSerialsForSelection = [];
let selectedSerialsSet = new Set();

function openSelectSerialsModal(p, warehouse, qty, callback) {
  serialsCurrentProduct = p;
  serialsTargetQty = qty;
  serialsModalCallback = callback;
  availableSerialsForSelection = getAvailableSerials(p.sku, warehouse);
  selectedSerialsSet.clear();
  
  document.getElementById("select-serials-req-qty").textContent = qty;
  document.getElementById("select-serials-sku").textContent = p.sku;
  document.getElementById("select-serials-target").textContent = qty;
  document.getElementById("select-serials-count").textContent = "0";
  document.getElementById("select-serials-search").value = "";
  
  renderSelectSerialsGrid(availableSerialsForSelection);
  document.getElementById("modal-select-serials").classList.remove("hidden");
}

function renderSelectSerialsGrid(list) {
  const grid = document.getElementById("select-serials-grid");
  grid.innerHTML = "";
  if (list.length === 0) {
    grid.innerHTML = `<p class="text-muted" style="grid-column: 1/-1;">No hay seriales disponibles en esta bodega para este producto.</p>`;
    return;
  }
  list.forEach(s => {
    const label = document.createElement("label");
    label.style.display = "flex";
    label.style.alignItems = "center";
    label.style.gap = "6px";
    label.style.cursor = "pointer";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.value = s;
    cb.className = "serial-checkbox";
    if (selectedSerialsSet.has(s)) cb.checked = true;
    cb.onchange = updateSelectSerialsCount;
    label.appendChild(cb);
    label.appendChild(document.createTextNode(s));
    grid.appendChild(label);
  });
}

document.getElementById("select-serials-search").addEventListener("input", function() {
  const q = this.value.toLowerCase();
  const filtered = availableSerialsForSelection.filter(s => s.toLowerCase().includes(q));
  renderSelectSerialsGrid(filtered);
});

function updateSelectSerialsCount() {
  const grid = document.getElementById("select-serials-grid");
  const checkboxes = grid.querySelectorAll(".serial-checkbox");
  checkboxes.forEach(cb => {
    if (cb.checked) selectedSerialsSet.add(cb.value);
    else selectedSerialsSet.delete(cb.value);
  });
  document.getElementById("select-serials-count").textContent = selectedSerialsSet.size;
}

document.getElementById("btn-close-select-serials").onclick = () => {
  document.getElementById("modal-select-serials").classList.add("hidden");
};

document.getElementById("btn-confirm-select-serials").onclick = () => {
  // Update in case any checks happened before confirming
  updateSelectSerialsCount();
  if (selectedSerialsSet.size !== serialsTargetQty) {
    showCustomAlert(`Debe seleccionar exactamente ${serialsTargetQty} seriales. Ha seleccionado ${selectedSerialsSet.size}.`);
    return;
  }
  document.getElementById("modal-select-serials").classList.add("hidden");
  if (serialsModalCallback) serialsModalCallback(Array.from(selectedSerialsSet));
};

function getCreatedSerialsForSku(sku) {
  let allSerials = [];
  State.ingresos.forEach(doc => {
    doc.items.forEach(item => {
      if (item.sku === sku && item.serials) {
        allSerials = allSerials.concat(item.serials);
      }
    });
  });
  return [...new Set(allSerials)];
}

let rotuloAvailableSerials = [];
function openRotuloSerialModal(sku) {
  const modal = document.getElementById("modal-rotulo-serial");
  const searchInput = document.getElementById("rotulo-serial-search");
  searchInput.value = "";
  
  rotuloAvailableSerials = getCreatedSerialsForSku(sku);
  
  renderRotuloSerialsList(rotuloAvailableSerials);
  modal.classList.remove("hidden");
}

function renderRotuloSerialsList(list) {
  const container = document.getElementById("rotulo-serial-list");
  container.innerHTML = "";
  
  if (list.length === 0) {
    container.innerHTML = `<p class="text-muted" style="padding: 10px; text-align: center;">No hay seriales disponibles para este producto.</p>`;
    return;
  }
  
  list.forEach(s => {
    const item = document.createElement("div");
    item.className = "serial-list-item";
    item.style.padding = "10px 14px";
    item.style.borderBottom = "1px solid #f1f5f9";
    item.style.cursor = "pointer";
    item.style.display = "flex";
    item.style.justifyContent = "space-between";
    item.style.alignItems = "center";
    item.style.borderRadius = "4px";
    item.style.transition = "background-color 0.2s";
    
    item.onmouseenter = () => item.style.backgroundColor = "#f1f5f9";
    item.onmouseleave = () => item.style.backgroundColor = "";
    
    item.innerHTML = `
      <span style="font-weight: 500; color: #1e293b;">${s}</span>
      <i data-lucide="chevron-right" style="width: 16px; height: 16px; color: #94a3b8;"></i>
    `;
    
    item.onclick = function() {
      const serialSelect = document.getElementById("rotulo-me-serial");
      let exists = false;
      for (let i = 0; i < serialSelect.options.length; i++) {
        if (serialSelect.options[i].value === s) {
          exists = true;
          break;
        }
      }
      if (!exists) {
        const opt = document.createElement("option");
        opt.value = s;
        opt.textContent = s;
        serialSelect.appendChild(opt);
      }
      serialSelect.value = s;
      
      document.getElementById("modal-rotulo-serial").classList.add("hidden");
      checkRotuloFormValidity();
    };
    
    container.appendChild(item);
  });
  
  lucide.createIcons();
}

document.getElementById("rotulo-serial-search").addEventListener("input", function() {
  const q = this.value.toLowerCase().trim();
  const filtered = rotuloAvailableSerials.filter(s => s.toLowerCase().includes(q));
  renderRotuloSerialsList(filtered);
});

document.getElementById("btn-close-rotulo-serial").onclick = () => {
  document.getElementById("modal-rotulo-serial").classList.add("hidden");
};

function attachContactInputFormat(el) {
  el.addEventListener("input", function() {
    this.value = this.value.replace(/[^0-9]/g, "").slice(0, 14);
  });
  el.addEventListener("keydown", function(e) {
    const allowed = ["Backspace","Delete","ArrowLeft","ArrowRight","Tab","Home","End"];
    if (allowed.includes(e.key)) return;
    if ((e.ctrlKey || e.metaKey) && ["a","c","v","x"].includes(e.key.toLowerCase())) return;
    if (!/^[0-9]$/.test(e.key)) e.preventDefault();
  });
}

// Adjuntar formato a datos del cliente en Ventas
attachIdCardInputFormat(document.getElementById("exit-client-cedula"));
attachContactInputFormat(document.getElementById("exit-client-contacto"));

// Adjuntar formato a Valor Envío
attachIdCardInputFormat(document.getElementById("exit-shipping-cost"));

// ==========================================================================
// MÓDULO FACTURACIÓN Y DOCUMENTOS COMERCIALES
// ==========================================================================
let currentFacturaType = "Cotización";
let facturacionItems = [];
let editingFacturaId = null;
let isViewingFacturaReadOnly = false;
let currentFacturaIdempotencyKey = generateIdempotencyKey();
let _facturaPreviewReqSeq = 0;

async function refreshFacturaConsecutivoPreview(docType = currentFacturaType) {
  if (editingFacturaId || isViewingFacturaReadOnly) return;
  const reqSeq = ++_facturaPreviewReqSeq;
  try {
    const res = await fetch(`/api/facturacion/next-preview?docType=${encodeURIComponent(docType)}`, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store"
    });
    if (!res.ok) return;
    const data = await res.json();
    if (
      reqSeq !== _facturaPreviewReqSeq ||
      editingFacturaId ||
      isViewingFacturaReadOnly ||
      currentFacturaType !== docType ||
      !data ||
      !data.nextId
    ) {
      return;
    }
    const consecSpan = document.getElementById("facturacion-consecutivo");
    if (consecSpan && consecSpan.textContent !== data.nextId) {
      consecSpan.textContent = data.nextId;
      updatePrintTemplate();
    }
  } catch (e) {
    // Fallback silencioso al estimador local si no hay red momentáneamente
  }
}

const GARANTIA_NOTA_TEXT = `*1 AÑO DE GARANTÍA POR DEFECTOS DE FÁBRICA 

** No se cubren daños derivados del mal uso del producto, accidentes o negligencia.

*** Todo costo de transporte, fletes y envíos derivados de la prestación de servicios de garantía o mantenimiento preventivo/correctivo correrá por cuenta exclusiva del cliente. La empresa no asumirá costos de logística ni traslados bajo ninguna circunstancia.`;

function escapeHtmlAttrValue(val) {
  return String(val || "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function inferFacturaItemRowType(item) {
  if (!item) return "catalog";
  if (item.rowType === "shipping" || item.rowType === "custom" || item.rowType === "catalog") {
    return item.rowType;
  }
  if (item.isCustom === true) return "custom";
  const dUpper = String(item.desc || "").trim().toUpperCase();
  if (dUpper === "ENVÍO" || dUpper === "ENVIO") return "shipping";
  return "catalog";
}

function syncFacturacionSpecialSwitches() {
  const toggleEnvio = document.getElementById("facturacion-toggle-envio");
  const toggleCustom = document.getElementById("facturacion-toggle-custom-prod");
  if (toggleEnvio) {
    toggleEnvio.checked = facturacionItems.some(it => inferFacturaItemRowType(it) === "shipping");
  }
  if (toggleCustom) {
    toggleCustom.checked = facturacionItems.some(it => inferFacturaItemRowType(it) === "custom");
  }
}

function setFacturacionFormReadOnly(readOnly) {
  isViewingFacturaReadOnly = Boolean(readOnly);
  const fieldIds = [
    "facturacion-fecha",
    "facturacion-nombre",
    "facturacion-nit",
    "facturacion-direccion",
    "facturacion-telefono",
    "facturacion-departamento",
    "facturacion-correo",
    "facturacion-observaciones",
    "facturacion-toggle-garantia",
    "facturacion-toggle-fe",
    "facturacion-toggle-retencion",
    "facturacion-toggle-envio",
    "facturacion-toggle-custom-prod"
  ];
  fieldIds.forEach(id => {
    const el = document.getElementById(id);
    if (el) el.disabled = isViewingFacturaReadOnly;
  });

  const ciudadSelect = document.getElementById("facturacion-ciudad");
  const deptoSelect = document.getElementById("facturacion-departamento");
  if (ciudadSelect) {
    ciudadSelect.disabled = isViewingFacturaReadOnly || !(deptoSelect && deptoSelect.value);
  }

  const actionsWrap = document.getElementById("facturacion-items-actions");
  if (actionsWrap) {
    actionsWrap.style.display = isViewingFacturaReadOnly ? "none" : "flex";
  }

  const btnAddRow = document.getElementById("btn-add-factura-row");
  if (btnAddRow) {
    btnAddRow.disabled = isViewingFacturaReadOnly;
    btnAddRow.style.display = isViewingFacturaReadOnly ? "none" : "";
  }
}

function resetFacturacionForm() {
  editingFacturaId = null;
  currentFacturaIdempotencyKey = generateIdempotencyKey();
  setFacturacionFormReadOnly(false);
  facturacionItems = [{
    rowType: "catalog",
    qty: 1,
    desc: "",
    unitPrice: 0,
    discount: 0
  }];
  const formEl = document.getElementById("form-facturacion");
  if (formEl) formEl.reset();
  const searchHistoryEl = document.getElementById("facturacion-search-history");
  if (searchHistoryEl) searchHistoryEl.value = "";
  const searchResultsEl = document.getElementById("facturacion-search-results");
  if (searchResultsEl) searchResultsEl.classList.add("hidden");
  const ciudadSelect = document.getElementById("facturacion-ciudad");
  if (ciudadSelect) {
    ciudadSelect.innerHTML = '<option value="">Seleccione Ciudad...</option>';
    ciudadSelect.disabled = true;
  }
  const obsTextarea = document.getElementById("facturacion-observaciones");
  if (obsTextarea) obsTextarea.value = "";
  ["facturacion-toggle-garantia", "facturacion-toggle-fe", "facturacion-toggle-retencion", "facturacion-toggle-envio", "facturacion-toggle-custom-prod"].forEach(tid => {
    const tEl = document.getElementById(tid);
    if (tEl) tEl.checked = false;
  });
  const retContainer = document.getElementById("container-facturacion-retencion");
  if (retContainer) retContainer.style.display = "none";
  const fechaInput = document.getElementById("facturacion-fecha");
  if (fechaInput) fechaInput.value = getLocalTodayYMD();

  const btnDeleteDoc = document.getElementById("btn-delete-factura-doc");
  const btnCancelEdit = document.getElementById("btn-cancel-edit-factura");
  const btnExportar = document.getElementById("btn-export-factura");
  if (btnDeleteDoc) {
    btnDeleteDoc.disabled = false;
    btnDeleteDoc.classList.add("hidden");
  }
  if (btnCancelEdit) {
    btnCancelEdit.disabled = false;
    btnCancelEdit.classList.add("hidden");
    btnCancelEdit.innerHTML = `<i data-lucide="x-circle"></i> Nuevo / Cancelar`;
  }
  if (btnExportar) {
    btnExportar.classList.remove("hidden");
    btnExportar.disabled = false;
    btnExportar.innerHTML = `<i data-lucide="download"></i> Generar y Exportar PDF`;
  }

  syncFacturacionSpecialSwitches();
  updateFacturacionHeader();
  renderFacturacionItems();
  updatePrintTemplate();
  refreshIconsIn(document.getElementById("module-facturacion"));
}

function formatFacturacionNumInput(input) {
  let val = input.value.replace(/\D/g, "");
  if (val !== "") {
    input.value = parseInt(val, 10).toLocaleString("es-CO");
  } else {
    input.value = "";
  }
}

function getUnformattedFacturacionNum(val) {
  if (!val) return 0;
  return parseInt(String(val).replace(/\D/g, ""), 10) || 0;
}

function initFacturacionModule() {
  if (!editingFacturaId) {
    document.getElementById("facturacion-fecha").value = getLocalTodayYMD();
  }
  
  const deptoSelect = document.getElementById("facturacion-departamento");
  const ciudadSelect = document.getElementById("facturacion-ciudad");
  
  if (deptoSelect.options.length <= 1) {
    deptoSelect.innerHTML = '<option value="">Seleccione Depto...</option>' + 
      Object.keys(COLOMBIA_GEODATA).sort().map(d => `<option value="${d}">${d}</option>`).join("");
      
    deptoSelect.addEventListener("change", function() {
      if(this.value && COLOMBIA_GEODATA[this.value]) {
        ciudadSelect.innerHTML = '<option value="">Seleccione Ciudad...</option>' + 
          COLOMBIA_GEODATA[this.value].sort().map(c => `<option value="${c}">${c}</option>`).join("");
        ciudadSelect.disabled = false;
      } else {
        ciudadSelect.innerHTML = '<option value="">Seleccione Ciudad...</option>';
        ciudadSelect.disabled = true;
      }
      updatePrintTemplate();
    });
    
    ciudadSelect.addEventListener("change", updatePrintTemplate);
    document.getElementById("facturacion-fecha").addEventListener("change", updatePrintTemplate);
    document.getElementById("facturacion-nombre").addEventListener("input", updatePrintTemplate);
    document.getElementById("facturacion-nit").addEventListener("input", function() {
      formatFacturacionNumInput(this);
      updatePrintTemplate();
    });
    document.getElementById("facturacion-direccion").addEventListener("input", updatePrintTemplate);
    document.getElementById("facturacion-telefono").addEventListener("input", updatePrintTemplate);
    document.getElementById("facturacion-correo").addEventListener("input", updatePrintTemplate);
    const FE_PREFIX = "Aplica para Factura Electrónica:";
    const feRegex = new RegExp(`${FE_PREFIX}\\s*(.*)`);
    const RET_TEXT = "Cliente Exige Retención: SÍ";

    document.getElementById("facturacion-observaciones").addEventListener("input", function() {
      const toggleGarantia = document.getElementById("facturacion-toggle-garantia");
      toggleGarantia.checked = this.value.includes(GARANTIA_NOTA_TEXT);
      
      const toggleFE = document.getElementById("facturacion-toggle-fe");
      toggleFE.checked = feRegex.test(this.value);
      const retContainer = document.getElementById("container-facturacion-retencion");
      retContainer.style.display = toggleFE.checked ? "flex" : "none";

      const toggleRet = document.getElementById("facturacion-toggle-retencion");
      toggleRet.checked = this.value.includes(RET_TEXT);

      updatePrintTemplate();
    });
    
    document.getElementById("facturacion-toggle-garantia").addEventListener("change", function() {
      const obsTextarea = document.getElementById("facturacion-observaciones");
      let currentVal = obsTextarea.value;
      
      if (this.checked) {
        if (!currentVal.includes(GARANTIA_NOTA_TEXT)) {
          if (currentVal.trim() === "") {
            obsTextarea.value = GARANTIA_NOTA_TEXT;
          } else {
            obsTextarea.value = currentVal.trim() + "\n\n" + GARANTIA_NOTA_TEXT;
          }
        }
      } else {
        if (currentVal.includes(GARANTIA_NOTA_TEXT)) {
          let newVal = currentVal.replace(GARANTIA_NOTA_TEXT, "").trim();
          obsTextarea.value = newVal;
        }
      }
      updatePrintTemplate();
    });

    const modalInvoice = document.getElementById("modal-invoice-prompt");
    const inputInvoice = document.getElementById("input-invoice-prompt");
    const toggleFE = document.getElementById("facturacion-toggle-fe");

    const closeInvoiceModal = () => {
      modalInvoice.classList.add("hidden");
    };

    const confirmInvoiceModal = () => {
      const invoiceNum = inputInvoice.value;
      const obsTextarea = document.getElementById("facturacion-observaciones");
      const retContainer = document.getElementById("container-facturacion-retencion");
      
      if (invoiceNum === null || invoiceNum.trim() === "") {
        toggleFE.checked = false;
        closeInvoiceModal();
        updatePrintTemplate();
        return;
      }
      
      let currentVal = obsTextarea.value;
      retContainer.style.display = "flex";
      let newFeText = FE_PREFIX + " " + invoiceNum.trim();
      if (!feRegex.test(currentVal)) {
        obsTextarea.value = currentVal.trim() === "" ? newFeText : currentVal.trim() + "\n" + newFeText;
      } else {
        obsTextarea.value = currentVal.replace(feRegex, newFeText);
      }
      closeInvoiceModal();
      updatePrintTemplate();
    };

    const cancelInvoiceModal = () => {
      toggleFE.checked = false;
      closeInvoiceModal();
      updatePrintTemplate();
    };

    document.getElementById("btn-confirm-invoice-prompt").addEventListener("click", confirmInvoiceModal);
    document.getElementById("btn-cancel-invoice-prompt").addEventListener("click", cancelInvoiceModal);
    document.getElementById("btn-close-invoice-prompt").addEventListener("click", cancelInvoiceModal);
    inputInvoice.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter") confirmInvoiceModal();
      if (evt.key === "Escape") cancelInvoiceModal();
    });

    toggleFE.addEventListener("change", function(e) {
      if (this.checked) {
        modalInvoice.classList.remove("hidden");
        inputInvoice.value = "";
        setTimeout(() => inputInvoice.focus(), 50);
      } else {
        const retContainer = document.getElementById("container-facturacion-retencion");
        const retToggle = document.getElementById("facturacion-toggle-retencion");
        retContainer.style.display = "none";
        retToggle.checked = false;
        
        const obsTextarea = document.getElementById("facturacion-observaciones");
        let newVal = obsTextarea.value;
        newVal = newVal.replace(feRegex, "");
        if (newVal.includes(RET_TEXT)) newVal = newVal.replace(RET_TEXT, "");
        newVal = newVal.replace(/\n\s*\n/g, '\n');
        obsTextarea.value = newVal.trim();
        updatePrintTemplate();
      }
    });

    document.getElementById("facturacion-toggle-retencion").addEventListener("change", function() {
      const obsTextarea = document.getElementById("facturacion-observaciones");
      let currentVal = obsTextarea.value;
      
      if (this.checked) {
        if (!currentVal.includes(RET_TEXT)) {
          obsTextarea.value = currentVal.trim() === "" ? RET_TEXT : currentVal.trim() + "\n" + RET_TEXT;
        }
      } else {
        if (currentVal.includes(RET_TEXT)) {
          let newVal = currentVal.replace(RET_TEXT, "").trim();
          obsTextarea.value = newVal;
        }
      }
      updatePrintTemplate();
    });

    // --- SWITCH: AGREGAR ENVÍO ---
    const toggleEnvio = document.getElementById("facturacion-toggle-envio");
    if (toggleEnvio) {
      toggleEnvio.addEventListener("change", function() {
        if (isViewingFacturaReadOnly) {
          syncFacturacionSpecialSwitches();
          return;
        }
        if (this.checked) {
          if (!facturacionItems.some(it => inferFacturaItemRowType(it) === "shipping")) {
            facturacionItems.push({
              rowType: "shipping",
              qty: 1,
              desc: "Envío",
              unitPrice: 0,
              discount: 0
            });
            renderFacturacionItems();
            updatePrintTemplate();
            setTimeout(() => {
              const shipIdx = facturacionItems.findIndex(it => inferFacturaItemRowType(it) === "shipping");
              if (shipIdx > -1) {
                document.querySelector(`#table-facturacion-items .item-price[data-index="${shipIdx}"]`)?.focus();
              }
            }, 30);
          }
        } else {
          facturacionItems = facturacionItems.filter(it => inferFacturaItemRowType(it) !== "shipping");
          if (facturacionItems.length === 0) {
            facturacionItems.push({ rowType: "catalog", qty: 1, desc: "", unitPrice: 0, discount: 0 });
          }
          renderFacturacionItems();
          updatePrintTemplate();
        }
      });
    }

    // --- SWITCH Y MODAL: AGREGAR PRODUCTO NO CREADO ---
    const toggleCustomProd = document.getElementById("facturacion-toggle-custom-prod");

    const openCustomProdModal = () => {
      if (isViewingFacturaReadOnly) return;
      openCustomProdPrompt(
        (count) => {
          // Si solo existe la fila inicial vacía de catálogo sin tocar, reemplazarla limpiamente
          if (
            facturacionItems.length === 1 &&
            inferFacturaItemRowType(facturacionItems[0]) === "catalog" &&
            !facturacionItems[0].desc &&
            !facturacionItems[0].unitPrice &&
            !facturacionItems[0].discount
          ) {
            facturacionItems = [];
          }

          const firstNewIdx = facturacionItems.length;
          for (let k = 0; k < count; k++) {
            facturacionItems.push({
              rowType: "custom",
              qty: 1,
              desc: "",
              unitPrice: 0,
              discount: 0
            });
          }

          syncFacturacionSpecialSwitches();
          renderFacturacionItems();
          updatePrintTemplate();

          setTimeout(() => {
            document.querySelector(`#table-facturacion-items .item-desc-custom[data-index="${firstNewIdx}"]`)?.focus();
          }, 40);
        },
        () => syncFacturacionSpecialSwitches()
      );
    };

    if (toggleCustomProd) {
      toggleCustomProd.addEventListener("change", async function() {
        if (isViewingFacturaReadOnly) {
          syncFacturacionSpecialSwitches();
          return;
        }
        if (this.checked) {
          openCustomProdModal();
        } else {
          const customRows = facturacionItems.filter(it => inferFacturaItemRowType(it) === "custom");
          const hasTypedData = customRows.some(it => (it.desc && it.desc.trim() !== "") || it.unitPrice > 0);
          if (hasTypedData) {
            const ok = await showCustomConfirm("¿Desea retirar todas las filas de 'Producto no creado' del documento actual?");
            if (!ok) {
              syncFacturacionSpecialSwitches();
              return;
            }
          }
          facturacionItems = facturacionItems.filter(it => inferFacturaItemRowType(it) !== "custom");
          if (facturacionItems.length === 0) {
            facturacionItems.push({ rowType: "catalog", qty: 1, desc: "", unitPrice: 0, discount: 0 });
          }
          syncFacturacionSpecialSwitches();
          renderFacturacionItems();
          updatePrintTemplate();
        }
      });

      // Permitir clic en la etiqueta "Agregar Producto no creado" para añadir más filas libres cuando ya está activo
      const customLabelSpan = toggleCustomProd.closest("div")?.querySelector("span");
      if (customLabelSpan) {
        customLabelSpan.style.cursor = "pointer";
        customLabelSpan.title = "Clic para agregar filas de producto no creado";
        customLabelSpan.addEventListener("click", () => {
          if (!isViewingFacturaReadOnly) openCustomProdModal();
        });
      }
    }
  }
  
  if (facturacionItems.length === 0) {
    facturacionItems.push({
      rowType: "catalog",
      qty: 1,
      desc: "",
      unitPrice: 0,
      discount: 0
    });
  }
  
  // Buscador de Facturas Anteriores
  const searchInput = document.getElementById("facturacion-search-history");
  const searchResults = document.getElementById("facturacion-search-results");

  if (searchInput && searchResults && !searchInput.dataset.bound) {
    searchInput.dataset.bound = "true";
    searchInput.addEventListener("input", function() {
      const q = this.value.trim().toLowerCase();
      if (!q) {
        searchResults.classList.add("hidden");
        return;
      }
      
      const norm = str => (str !== null && str !== undefined) ? String(str).normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[\s.,-]/g, "").toLowerCase() : "";
      const query = norm(q);
      
      const matches = State.facturacion.filter(f => {
        return norm(f.client).includes(query) || norm(f.nit).includes(query) || norm(f.id).includes(query);
      }).slice(0, 10);
      
      if (matches.length > 0) {
        searchResults.innerHTML = matches.map(f => `
          <div class="search-result-item" style="padding: 10px; border-bottom: 1px solid #eee; cursor: pointer; display: flex; flex-direction: column;" onclick="loadFacturaIntoForm('${f.id}')">
            <span style="font-weight: bold; color: #0f766e;">${f.docType} ${f.id}</span>
            <span style="font-size: 12px; color: #555;"><i data-lucide="user" style="width: 12px; height: 12px;"></i> ${f.client} | CC/NIT: ${f.nit}</span>
            <span style="font-size: 11px; color: #888;">${f.date} - Total: $${parseInt(f.total || 0).toLocaleString('es-CO')}</span>
          </div>
        `).join("");
        searchResults.classList.remove("hidden");
        lucide.createIcons();
      } else {
        searchResults.innerHTML = `<div style="padding: 10px; color: #999; font-size: 12px; text-align: center;">No se encontraron documentos.</div>`;
        searchResults.classList.remove("hidden");
      }
    });

    document.addEventListener("click", function(e) {
      if (searchInput && searchResults && !searchInput.contains(e.target) && !searchResults.contains(e.target)) {
        searchResults.classList.add("hidden");
      }
    });
  }

  const btnCancelEdit = document.getElementById("btn-cancel-edit-factura");
  if (btnCancelEdit && !btnCancelEdit.dataset.bound) {
    btnCancelEdit.dataset.bound = "true";
    btnCancelEdit.addEventListener("click", () => {
      resetFacturacionForm();
      showToast("Formulario listo para nuevo documento", "info");
    });
  }

  const btnDeleteDoc = document.getElementById("btn-delete-factura-doc");
  if (btnDeleteDoc && !btnDeleteDoc.dataset.bound) {
    btnDeleteDoc.dataset.bound = "true";
    btnDeleteDoc.addEventListener("click", async () => {
      if (!editingFacturaId || isExportingFactura) return;
      if (!State.activeUser || State.activeUser.role !== "Administrador") {
        showCustomAlert("Solo un usuario con rol Administrador puede modificar o eliminar una Cotización, Pre-Factura o Factura.", "error");
        return;
      }
      const idToDelete = editingFacturaId;
      if (await showCustomConfirm(`¿Está seguro de eliminar el documento ${idToDelete} de forma permanente?`)) {
        btnDeleteDoc.disabled = true;
        try {
          const delRes = await fetch(`/api/facturacion/${encodeURIComponent(idToDelete)}`, {
            method: "DELETE",
            credentials: "same-origin"
          });
          if (!delRes.ok) {
            const errJson = await delRes.json().catch(() => ({}));
            showCustomAlert(errJson.error || "No fue posible eliminar el documento en el servidor.", "error");
            return;
          }
          removeStateRecord("facturacion", idToDelete, "id");
          updateSummaryWidget();
          renderDocumentsHistory();
          resetFacturacionForm();
          showCustomAlert(`Documento ${idToDelete} eliminado correctamente.`);
        } catch (err) {
          console.error("Error eliminando factura:", err);
          showCustomAlert("Error de conexión al eliminar el documento.", "error");
        } finally {
          btnDeleteDoc.disabled = false;
        }
      }
    });
  }
  
  updateFacturacionHeader();
  renderFacturacionItems();
  updatePrintTemplate();
}

window.loadFacturaIntoForm = function(id) {
  const f = State.facturacion.find(d => d.id === id);
  if (!f) return;

  const isAdmin = Boolean(State.activeUser && State.activeUser.role === "Administrador");

  editingFacturaId = f.id;
  currentFacturaType = f.docType;
  
  document.querySelectorAll(".btn-doc-type").forEach(b => {
    b.classList.remove("btn-primary");
    b.classList.add("btn-secondary");
    if (b.getAttribute("data-type") === f.docType) {
      b.classList.remove("btn-secondary");
      b.classList.add("btn-primary");
    }
  });
  
  document.getElementById("facturacion-fecha").value = f.date || getLocalTodayYMD();
  document.getElementById("facturacion-nombre").value = f.client || "";
  
  const nitInput = document.getElementById("facturacion-nit");
  nitInput.value = f.nit || "";
  formatFacturacionNumInput(nitInput);
  
  document.getElementById("facturacion-direccion").value = f.direccion || "";
  document.getElementById("facturacion-telefono").value = f.telefono || "";
  document.getElementById("facturacion-correo").value = f.correo || "";
  
  const deptoSelect = document.getElementById("facturacion-departamento");
  const ciudadSelect = document.getElementById("facturacion-ciudad");
  
  if (f.departamento && deptoSelect.querySelector(`option[value="${f.departamento}"]`)) {
    deptoSelect.value = f.departamento;
    if (COLOMBIA_GEODATA[f.departamento]) {
      ciudadSelect.innerHTML = '<option value="">Seleccione Ciudad...</option>' + 
        COLOMBIA_GEODATA[f.departamento].sort().map(c => `<option value="${c}">${c}</option>`).join("");
      ciudadSelect.disabled = false;
      if (f.ciudad && ciudadSelect.querySelector(`option[value="${f.ciudad}"]`)) {
        ciudadSelect.value = f.ciudad;
      }
    }
  } else {
    deptoSelect.value = "";
    ciudadSelect.innerHTML = '<option value="">Seleccione Ciudad...</option>';
    ciudadSelect.disabled = true;
  }
  
  const obsInput = document.getElementById("facturacion-observaciones");
  obsInput.value = f.observaciones || "";
  obsInput.dispatchEvent(new Event("input"));
  
  if (f.items && f.items.length > 0) {
    facturacionItems = f.items.map(i => {
      const rType = inferFacturaItemRowType(i);
      return {
        rowType: rType,
        qty: i.qty || 1,
        desc: rType === "shipping" ? "Envío" : (i.desc || ""),
        unitPrice: i.unitPrice || 0,
        discount: i.discount || 0
      };
    });
  } else {
    facturacionItems = [{
      rowType: "catalog",
      qty: 1,
      desc: "",
      unitPrice: 0,
      discount: 0
    }];
  }
  
  const searchInput = document.getElementById("facturacion-search-history");
  if (searchInput) searchInput.value = "";
  document.getElementById("facturacion-search-results").classList.add("hidden");
  
  const btnExportar = document.getElementById("btn-export-factura");
  const btnDeleteDoc = document.getElementById("btn-delete-factura-doc");
  const btnCancelEdit = document.getElementById("btn-cancel-edit-factura");

  if (isAdmin) {
    setFacturacionFormReadOnly(false);
    if (btnExportar) {
      btnExportar.classList.remove("hidden");
      btnExportar.disabled = false;
      btnExportar.innerHTML = `<i data-lucide="save"></i> Guardar Cambios y Exportar PDF`;
    }
    if (btnDeleteDoc) btnDeleteDoc.classList.remove("hidden");
    if (btnCancelEdit) {
      btnCancelEdit.classList.remove("hidden");
      btnCancelEdit.innerHTML = `<i data-lucide="x-circle"></i> Nuevo / Cancelar`;
    }
    showToast(`Editando ${f.docType} ${f.id}`, "success");
  } else {
    setFacturacionFormReadOnly(true);
    if (btnExportar) btnExportar.classList.add("hidden");
    if (btnDeleteDoc) btnDeleteDoc.classList.add("hidden");
    if (btnCancelEdit) {
      btnCancelEdit.classList.remove("hidden");
      btnCancelEdit.innerHTML = `<i data-lucide="plus-circle"></i> Crear Nuevo Documento`;
    }
    showToast(`Visualizando ${f.docType} ${f.id} (Solo lectura)`, "info");
  }

  syncFacturacionSpecialSwitches();
  updateFacturacionHeader();
  renderFacturacionItems();
  updatePrintTemplate();
  refreshIconsIn(document.getElementById("module-facturacion"));
};


function isMeOrAccesoriosProductDesc(desc) {
  if (!desc) return false;
  const target = String(desc).trim().toUpperCase();
  const prod = State.products.find(p => p && String(p.name || "").trim().toUpperCase() === target);
  return Boolean(prod && (prod.category === "ME" || prod.category === "Accesorios ME"));
}

function getNextFacturaConsecutivo(docType) {
  const prefix = docType === "Cotización" ? "COT" : (docType === "Pre-Factura" ? "PRE" : "FAC");
  const prefixTag = `${prefix}-`;
  let maxNum = 1000;
  const list = Array.isArray(State.facturacion) ? State.facturacion : [];
  for (let i = 0; i < list.length; i++) {
    const f = list[i];
    if (!f) continue;
    const fid = String(f.id || "").trim().toUpperCase();
    if (f.docType === docType || fid.startsWith(prefixTag)) {
      const parts = fid.split("-");
      const num = parts.length > 1 ? (parseInt(parts[parts.length - 1], 10) || 0) : 0;
      if (num > maxNum) maxNum = num;
    }
  }
  const nextNum = maxNum + 1;
  return `${prefix}-${String(nextNum).padStart(4, "0")}`;
}

document.querySelectorAll(".btn-doc-type").forEach(btn => {
  btn.addEventListener("click", function() {
    if (isExportingFactura) return;
    const selectedType = this.getAttribute("data-type");
    if (isViewingFacturaReadOnly) {
      resetFacturacionForm();
    } else if (editingFacturaId && selectedType !== currentFacturaType) {
      showCustomAlert(`Está editando el documento ${editingFacturaId} (${currentFacturaType}). Los cambios se guardan sobre el mismo consecutivo. Si desea crear un documento nuevo, haga clic en "Nuevo / Cancelar".`, "warning");
      return;
    } else if (!editingFacturaId && selectedType === "Factura De Venta") {
      const hasRestricted = facturacionItems.some(it => isMeOrAccesoriosProductDesc(it.desc));
      if (hasRestricted) {
        showCustomAlert("No se puede realizar una Factura de Venta de productos ME o Accesorios ME directamente en Facturación sin registrar la venta. Regístrela desde el módulo Ventas para emitir la factura inmediatamente.", "warning");
        return;
      }
    }
    document.querySelectorAll(".btn-doc-type").forEach(b => {
      b.classList.remove("btn-primary");
      b.classList.add("btn-secondary");
    });
    this.classList.remove("btn-secondary");
    this.classList.add("btn-primary");
    if (!editingFacturaId && currentFacturaType !== selectedType) {
      currentFacturaIdempotencyKey = generateIdempotencyKey();
    }
    currentFacturaType = selectedType;
    updateFacturacionHeader();
    renderFacturacionItems();
    updatePrintTemplate();
  });
});

function updateFacturacionHeader() {
  let consec = editingFacturaId;
  if (!consec) {
    consec = getNextFacturaConsecutivo(currentFacturaType);
  }
  
  document.getElementById("facturacion-doc-title").innerHTML = `${currentFacturaType} No. <span id="facturacion-consecutivo">${consec}</span>`;
  
  const containerFE = document.getElementById("container-facturacion-fe");
  const toggleFE = document.getElementById("facturacion-toggle-fe");
  const toggleRet = document.getElementById("facturacion-toggle-retencion");
  const containerRet = document.getElementById("container-facturacion-retencion");

  if (currentFacturaType === "Factura De Venta") {
    containerFE.style.display = "flex";
  } else {
    containerFE.style.display = "none";
    if (toggleFE.checked || toggleRet.checked) {
      toggleFE.checked = false;
      toggleRet.checked = false;
      containerRet.style.display = "none";
      toggleFE.dispatchEvent(new Event('change'));
    }
  }

  updatePrintTemplate();
  if (!editingFacturaId && !isViewingFacturaReadOnly) {
    refreshFacturaConsecutivoPreview(currentFacturaType);
  }
}

document.getElementById("btn-add-factura-row").addEventListener("click", () => {
  if (isViewingFacturaReadOnly) return;
  facturacionItems.push({
    rowType: "catalog",
    qty: 1,
    desc: "",
    unitPrice: 0,
    discount: 0
  });
  renderFacturacionItems();
  updatePrintTemplate();
});

function renderFacturacionItems() {
  const tbody = document.querySelector("#table-facturacion-items tbody");
  tbody.innerHTML = "";
  
  let subtotal = 0;
  let totalDcto = 0;

  const blockDirectMeInvoice = currentFacturaType === "Factura De Venta" && !editingFacturaId && !isViewingFacturaReadOnly;
  const sortedProducts = [...State.products].sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
  const productOptions = sortedProducts.map(p => {
    const isRestrictedMe = blockDirectMeInvoice && (p.category === "ME" || p.category === "Accesorios ME");
    if (isRestrictedMe) {
      return `<option value="${p.name}" disabled>${p.name} (Emitir desde módulo Ventas)</option>`;
    }
    return `<option value="${p.name}">${p.name}</option>`;
  }).join("");
  const disabledAttr = isViewingFacturaReadOnly ? "disabled" : "";

  facturacionItems.forEach((item, index) => {
    const rType = inferFacturaItemRowType(item);
    item.rowType = rType;
    const itemTotal = item.qty * (item.unitPrice - item.discount);
    subtotal += (item.qty * item.unitPrice);
    totalDcto += (item.qty * item.discount);

    let descControlHtml = "";
    if (rType === "shipping") {
      descControlHtml = `
        <input type="text" class="form-control item-desc-shipping" value="${escapeHtmlAttrValue(item.desc || 'Envío')}"
          readonly data-index="${index}" style="font-weight: 600; color: #0f766e; background: rgba(15, 118, 110, 0.06);">
      `;
    } else if (rType === "custom") {
      descControlHtml = `
        <input type="text" class="form-control item-desc-custom" value="${escapeHtmlAttrValue(item.desc || '')}"
          placeholder="Descripción del producto no creado..." data-index="${index}" autocomplete="off" ${disabledAttr}>
      `;
    } else {
      descControlHtml = `
        <select class="form-control item-desc" data-index="${index}" ${disabledAttr}>
          <option value="">Seleccione producto...</option>
          ${productOptions}
        </select>
      `;
    }

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td><input type="number" class="form-control item-qty" value="${item.qty}" min="1" data-index="${index}" ${disabledAttr}></td>
      <td>${descControlHtml}</td>
      <td>
        <div class="input-icon-wrapper">
          <i data-lucide="dollar-sign" style="width: 14px; height: 14px;"></i>
          <input type="text" class="form-control item-price" inputmode="numeric" autocomplete="off" value="${item.unitPrice ? item.unitPrice.toLocaleString('es-CO') : ''}" placeholder="0" data-index="${index}" style="padding-left: 30px;" ${disabledAttr}>
        </div>
      </td>
      <td>
        <div class="input-icon-wrapper">
          <i data-lucide="dollar-sign" style="width: 14px; height: 14px;"></i>
          <input type="text" class="form-control item-dcto" inputmode="numeric" autocomplete="off" value="${item.discount ? item.discount.toLocaleString('es-CO') : ''}" placeholder="0" data-index="${index}" style="padding-left: 30px;" ${disabledAttr}>
        </div>
      </td>
      <td style="vertical-align: middle; font-weight: bold; text-align: right;">$ ${itemTotal.toLocaleString("es-CO")}</td>
      <td style="vertical-align: middle;">
        ${isViewingFacturaReadOnly ? '' : `<button type="button" class="btn btn-danger btn-sm btn-del-factura-row" data-index="${index}"><i data-lucide="trash"></i></button>`}
      </td>
    `;
    tbody.appendChild(tr);

    if (rType === "catalog" && item.desc) {
      const sel = tr.querySelector(".item-desc");
      if (sel) {
        const matchOpt = Array.from(sel.options).find(o => o.value.toUpperCase() === String(item.desc).trim().toUpperCase());
        if (matchOpt) {
          sel.value = matchOpt.value;
        } else {
          const opt = document.createElement("option");
          opt.value = item.desc;
          opt.textContent = item.desc;
          sel.appendChild(opt);
          sel.value = item.desc;
        }
      }
    }
  });

  refreshIconsIn(tbody);

  tbody.querySelectorAll(".item-qty").forEach(input => {
    input.addEventListener("input", function() {
      const idx = parseInt(this.getAttribute("data-index"), 10);
      facturacionItems[idx].qty = Math.max(1, parseInt(this.value, 10) || 1);
      updateFacturacionTotals();
      updatePrintTemplate();
    });
  });
  tbody.querySelectorAll(".item-desc").forEach(select => {
    select.addEventListener("change", function() {
      const idx = parseInt(this.getAttribute("data-index"), 10);
      if (blockDirectMeInvoice && isMeOrAccesoriosProductDesc(this.value)) {
        showCustomAlert("No se puede realizar una Factura de Venta de productos ME o Accesorios ME en Facturación sin registrar la venta primero.", "warning");
        this.value = "";
        facturacionItems[idx].desc = "";
      } else {
        facturacionItems[idx].desc = this.value;
      }
      updatePrintTemplate();
    });
  });
  tbody.querySelectorAll(".item-desc-custom").forEach(input => {
    input.addEventListener("input", function() {
      const idx = parseInt(this.getAttribute("data-index"), 10);
      facturacionItems[idx].desc = this.value;
      updatePrintTemplate();
    });
  });
  tbody.querySelectorAll(".item-price").forEach(input => {
    input.addEventListener("input", function() {
      formatFacturacionNumInput(this);
      const idx = parseInt(this.getAttribute("data-index"), 10);
      facturacionItems[idx].unitPrice = getUnformattedFacturacionNum(this.value);
      updateFacturacionTotals();
      updatePrintTemplate();
    });
  });
  tbody.querySelectorAll(".item-dcto").forEach(input => {
    input.addEventListener("input", function() {
      formatFacturacionNumInput(this);
      const idx = parseInt(this.getAttribute("data-index"), 10);
      facturacionItems[idx].discount = getUnformattedFacturacionNum(this.value);
      updateFacturacionTotals();
      updatePrintTemplate();
    });
  });
  tbody.querySelectorAll(".btn-del-factura-row").forEach(btn => {
    btn.addEventListener("click", function() {
      const idx = parseInt(this.getAttribute("data-index"), 10);
      facturacionItems.splice(idx, 1);
      if (facturacionItems.length === 0) {
        facturacionItems.push({ rowType: "catalog", qty: 1, desc: "", unitPrice: 0, discount: 0 });
      }
      syncFacturacionSpecialSwitches();
      renderFacturacionItems();
      updatePrintTemplate();
    });
  });

  syncFacturacionSpecialSwitches();
  const totalPagar = subtotal - totalDcto;
  document.getElementById("facturacion-subtotal").textContent = `$ ${subtotal.toLocaleString("es-CO")}`;
  document.getElementById("facturacion-descuento").textContent = `$ ${totalDcto.toLocaleString("es-CO")}`;
  document.getElementById("facturacion-total-pagar").textContent = `$ ${totalPagar.toLocaleString("es-CO")}`;
}

function updateFacturacionTotals() {
  let subtotal = 0;
  let totalDcto = 0;
  const tbody = document.querySelector("#table-facturacion-items tbody");

  facturacionItems.forEach((item, index) => {
    const itemTotal = item.qty * (item.unitPrice - item.discount);
    subtotal += (item.qty * item.unitPrice);
    totalDcto += (item.qty * item.discount);

    const tr = tbody.children[index];
    if (tr && tr.children[4]) {
      tr.children[4].textContent = `$ ${itemTotal.toLocaleString("es-CO")}`;
    }
  });

  const totalPagar = subtotal - totalDcto;
  document.getElementById("facturacion-subtotal").textContent = `$ ${subtotal.toLocaleString("es-CO")}`;
  document.getElementById("facturacion-descuento").textContent = `$ ${totalDcto.toLocaleString("es-CO")}`;
  document.getElementById("facturacion-total-pagar").textContent = `$ ${totalPagar.toLocaleString("es-CO")}`;
}

function updatePrintTemplate() {
  const fecha = document.getElementById("facturacion-fecha").value;
  const nombre = document.getElementById("facturacion-nombre").value.trim().toUpperCase();
  const nit = document.getElementById("facturacion-nit").value.trim().toUpperCase();
  const dir = document.getElementById("facturacion-direccion").value.trim().toUpperCase();
  const tel = document.getElementById("facturacion-telefono").value.trim().toUpperCase();
  
  const dptoEl = document.getElementById("facturacion-departamento");
  const ciudadEl = document.getElementById("facturacion-ciudad");
  const dptoText = dptoEl.options[dptoEl.selectedIndex]?.text || "";
  const ciudadText = ciudadEl.options[ciudadEl.selectedIndex]?.text || "";
  const ciudadFinal = ciudadText && ciudadText !== "Seleccione Ciudad..." ? `${ciudadText} - ${dptoText}`.toUpperCase() : "";
  
  const correo = document.getElementById("facturacion-correo").value.trim().toUpperCase();
  const obs = document.getElementById("facturacion-observaciones").value.trim().toUpperCase();
  
  const consecElement = document.getElementById("facturacion-consecutivo").textContent;
  
  document.getElementById("print-doc-title").innerHTML = `${currentFacturaType} No. <span style="font-weight: bold; color: #0f766e;">${consecElement}</span>`;
  document.getElementById("print-fecha").textContent = fecha;
  document.getElementById("print-nombre").textContent = nombre;
  document.getElementById("print-nit").textContent = nit;
  document.getElementById("print-direccion").textContent = dir;
  document.getElementById("print-telefono").textContent = tel;
  document.getElementById("print-ciudad").textContent = ciudadFinal;
  document.getElementById("print-correo").textContent = correo;
  
  const printTbody = document.getElementById("print-table-body");
  printTbody.innerHTML = "";
  
  let subtotal = 0;
  let totalDcto = 0;
  
  facturacionItems.forEach(item => {
    if (!item.desc) return; // Only show populated items in the preview
    const itemTotal = item.qty * (item.unitPrice - item.discount);
    subtotal += (item.qty * item.unitPrice);
    totalDcto += (item.qty * item.discount);
    
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td style="padding: 8px; border: 1px solid #7393a7; text-align: center;">${item.qty}</td>
      <td style="padding: 8px; border: 1px solid #7393a7;">${item.desc.toUpperCase()}</td>
      <td style="padding: 8px; border: 1px solid #7393a7; text-align: right;">$ ${item.unitPrice.toLocaleString("es-CO")}</td>
      <td style="padding: 8px; border: 1px solid #7393a7; text-align: right;">$ ${item.discount.toLocaleString("es-CO")}</td>
      <td style="padding: 8px; border: 1px solid #7393a7; text-align: right; font-weight: bold;">$ ${itemTotal.toLocaleString("es-CO")}</td>
    `;
    printTbody.appendChild(tr);
  });
  
  const totalPagar = subtotal - totalDcto;
  
  document.getElementById("print-total").textContent = `$ ${subtotal.toLocaleString("es-CO")}`;
  document.getElementById("print-total-dcto").textContent = `$ ${totalDcto.toLocaleString("es-CO")}`;
  document.getElementById("print-total-pagar").textContent = `$ ${totalPagar.toLocaleString("es-CO")}`;
  document.getElementById("print-observaciones").textContent = obs;
}

let cachedFacturaLogoAsset = null;

function getOptimizedFacturaLogo() {
  if (cachedFacturaLogoAsset) return cachedFacturaLogoAsset;
  const imgEl = document.getElementById("print-logo");
  if (!imgEl || !imgEl.complete || !imgEl.naturalWidth || !imgEl.naturalHeight) {
    return null;
  }
  try {
    const targetW = Math.min(360, imgEl.naturalWidth);
    const ratio = imgEl.naturalWidth / imgEl.naturalHeight;
    const targetH = Math.max(1, Math.round(targetW / ratio));
    const c = document.createElement("canvas");
    c.width = targetW;
    c.height = targetH;
    const ctx = c.getContext("2d");
    ctx.drawImage(imgEl, 0, 0, targetW, targetH);
    cachedFacturaLogoAsset = {
      dataUrl: c.toDataURL("image/png"),
      ratio: ratio
    };
    c.width = 0;
    c.height = 0;
    return cachedFacturaLogoAsset;
  } catch (e) {
    return { dataUrl: imgEl.src, ratio: imgEl.naturalWidth / imgEl.naturalHeight };
  }
}

function pdfSafeStr(val) {
  if (val === null || val === undefined) return "";
  return String(val).replace(/[^\x09\x0A\x0D\x20-\xFF]/g, "").trim();
}

async function exportFacturaVectorPDF(docData, customFilename) {
  const JsPDFCtor = getJsPDFConstructor();
  const docTypeLabel = pdfSafeStr(docData.subType || docData.docType || "Cotización");
  const docId = pdfSafeStr(docData.id || "");
  const clientName = pdfSafeStr(docData.client || "").toUpperCase();
  const filename = customFilename || `${docTypeLabel}_${docId}_${clientName}.pdf`;

  if (!JsPDFCtor) {
    // Fallback solo si el CDN de jsPDF no cargó
    const element = document.getElementById("factura-print-template");
    const clone = element.cloneNode(true);
    clone.style.transform = "none";
    await html2pdf().set({
      margin: 0,
      filename: filename,
      image: { type: 'jpeg', quality: 0.95 },
      html2canvas: { scale: 1.5, useCORS: true, logging: false },
      jsPDF: { unit: 'in', format: 'letter', orientation: 'portrait' }
    }).from(clone).save();
    return;
  }

  // Generación vectorial nativa ultrarrápida (< 30 ms) en tamaño Carta (612 x 792 pt)
  const pdf = new JsPDFCtor({
    unit: "pt",
    format: "letter",
    orientation: "portrait",
    compress: true
  });

  const marginX = 36; // 0.5 in (48px a 96dpi)
  const contentW = 540; // 612 - 72
  const rightX = marginX + contentW; // 576
  const pageBottomLimit = 748;

  // --- CABECERA ---
  let y = 54;
  const titlePrefix = `${docTypeLabel} No. `;
  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(20);
  pdf.setTextColor(51, 51, 51);
  pdf.text(titlePrefix, marginX, y);

  const prefixW = pdf.getTextWidth(titlePrefix);
  pdf.setFont("helvetica", "bold");
  pdf.setTextColor(15, 118, 110); // #0f766e
  pdf.text(docId, marginX + prefixW, y);

  y += 18;
  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(10.5);
  pdf.setTextColor(15, 118, 110);
  pdf.text("TECNOLOGÍA Y MOVILIDAD SAS", marginX, y);

  y += 14;
  pdf.setFont("helvetica", "normal");
  pdf.setFontSize(9);
  pdf.setTextColor(51, 51, 51);
  const companyLines = [
    "NIT 901.818.992-1",
    "CEL: (57) 3247772247",
    "Calle 76 # 45A-11 Piso 4",
    "Itagüí - Colombia",
    "gerencia@tecnologiaymovilidad.com"
  ];
  companyLines.forEach(line => {
    pdf.text(line, marginX, y);
    y += 12.5;
  });

  const logo = getOptimizedFacturaLogo();
  if (logo && logo.dataUrl) {
    const maxLogoW = 132;
    const maxLogoH = 76;
    let drawW = maxLogoW;
    let drawH = drawW / (logo.ratio || 1.07);
    if (drawH > maxLogoH) {
      drawH = maxLogoH;
      drawW = drawH * (logo.ratio || 1.07);
    }
    try {
      pdf.addImage(logo.dataUrl, "PNG", rightX - drawW, 38, drawW, drawH, "tym_logo", "FAST");
    } catch (e) {}
  }

  y += 4;
  pdf.setDrawColor(15, 118, 110);
  pdf.setLineWidth(1.5);
  pdf.line(marginX, y, rightX, y);

  // --- DATOS DEL CLIENTE ---
  y += 18;
  const ciudadDisplay = docData.ciudad
    ? pdfSafeStr(`${docData.ciudad}${docData.departamento ? ' - ' + docData.departamento : ''}`).toUpperCase()
    : "";
  const nitRaw = pdfSafeStr(docData.nit || "").replace(/\D/g, "");
  const nitDisplay = nitRaw ? parseInt(nitRaw, 10).toLocaleString("es-CO") : pdfSafeStr(docData.nit || "");
  const telDisplay = pdfSafeStr(docData.telefono || "");
  const dirDisplay = pdfSafeStr(docData.direccion || "").toUpperCase();
  const correoDisplay = pdfSafeStr(docData.correo || "").toUpperCase();
  const fechaDisplay = pdfSafeStr(docData.date || "");

  const drawLabelValue = (label, value, lx, vx, curY, maxW) => {
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(9.5);
    pdf.setTextColor(51, 51, 51);
    pdf.text(label, lx, curY);
    pdf.setFont("helvetica", "normal");
    if (!value) return 14;
    const lines = pdf.splitTextToSize(value, maxW);
    lines.forEach((ln, idx) => {
      pdf.text(ln, vx, curY + idx * 12);
    });
    return Math.max(14, lines.length * 12 + 2);
  };

  y += drawLabelValue("Fecha:", fechaDisplay, marginX, marginX + 70, y, 200);
  const hNombre = drawLabelValue("Nombre:", clientName, marginX, marginX + 70, y, 198);
  const hTel = drawLabelValue("Teléfono:", telDisplay, marginX + 278, marginX + 346, y, 190);
  y += Math.max(hNombre, hTel);

  const hNit = drawLabelValue("Nit:", nitDisplay, marginX, marginX + 70, y, 198);
  const hCiudad = drawLabelValue("Ciudad:", ciudadDisplay, marginX + 278, marginX + 346, y, 190);
  y += Math.max(hNit, hCiudad);

  y += drawLabelValue("Direccion:", dirDisplay, marginX, marginX + 70, y, contentW - 70);
  y += drawLabelValue("Correo:", correoDisplay, marginX, marginX + 70, y, contentW - 70);

  // --- TABLA DE ÍTEMS ---
  y += 10;
  const colWidths = [54, 243, 81, 81, 81]; // 10%, 45%, 15%, 15%, 15% = 540pt
  const colX = [
    marginX,
    marginX + colWidths[0],
    marginX + colWidths[0] + colWidths[1],
    marginX + colWidths[0] + colWidths[1] + colWidths[2],
    marginX + colWidths[0] + colWidths[1] + colWidths[2] + colWidths[3]
  ];

  const drawItemsHeader = (topY) => {
    const headerH = 22;
    pdf.setFillColor(15, 76, 92); // #0f4c5c
    pdf.setDrawColor(115, 147, 167); // #7393a7
    pdf.setLineWidth(0.6);
    for (let i = 0; i < 5; i++) {
      pdf.rect(colX[i], topY, colWidths[i], headerH, "FD");
    }
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(9.5);
    pdf.setTextColor(255, 255, 255);
    const textY = topY + 14.5;
    pdf.text("Cantidad", colX[0] + colWidths[0] / 2, textY, { align: "center" });
    pdf.text("Descripción", colX[1] + 6, textY);
    pdf.text("Valor Unidad", colX[2] + colWidths[2] - 6, textY, { align: "right" });
    pdf.text("Valor Dcto", colX[3] + colWidths[3] - 6, textY, { align: "right" });
    pdf.text("Valor Total", colX[4] + colWidths[4] - 6, textY, { align: "right" });
    return topY + headerH;
  };

  y = drawItemsHeader(y);

  let subtotal = 0;
  let totalDcto = 0;
  const itemsList = Array.isArray(docData.items) ? docData.items : [];

  itemsList.forEach(item => {
    if (!item || !item.desc) return;
    const qty = Number(item.qty) || 0;
    const unitPrice = Number(item.unitPrice) || 0;
    const discount = Number(item.discount) || 0;
    const itemTotal = qty * (unitPrice - discount);
    subtotal += qty * unitPrice;
    totalDcto += qty * discount;

    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(9.2);
    const descLines = pdf.splitTextToSize(pdfSafeStr(item.desc).toUpperCase(), colWidths[1] - 12);
    const rowH = Math.max(21, descLines.length * 11.5 + 9);

    if (y + rowH > pageBottomLimit) {
      pdf.addPage();
      y = drawItemsHeader(36);
    }

    pdf.setDrawColor(115, 147, 167);
    pdf.setLineWidth(0.6);
    for (let i = 0; i < 5; i++) {
      pdf.rect(colX[i], y, colWidths[i], rowH, "S");
    }

    const baseTextY = y + 13.5;
    pdf.setTextColor(51, 51, 51);
    pdf.setFont("helvetica", "normal");
    pdf.text(String(qty), colX[0] + colWidths[0] / 2, baseTextY, { align: "center" });
    descLines.forEach((ln, idx) => {
      pdf.text(ln, colX[1] + 6, baseTextY + idx * 11.5);
    });
    pdf.text(`$ ${Math.round(unitPrice).toLocaleString("es-CO")}`, colX[2] + colWidths[2] - 6, baseTextY, { align: "right" });
    pdf.text(`$ ${Math.round(discount).toLocaleString("es-CO")}`, colX[3] + colWidths[3] - 6, baseTextY, { align: "right" });

    pdf.setFont("helvetica", "bold");
    pdf.text(`$ ${Math.round(itemTotal).toLocaleString("es-CO")}`, colX[4] + colWidths[4] - 6, baseTextY, { align: "right" });

    y += rowH;
  });

  if (itemsList.length === 0 && docData.total) {
    subtotal = Number(docData.total) || 0;
  }
  const totalPagar = subtotal - totalDcto;

  // --- OBSERVACIONES Y TOTALES ---
  y += 16;
  if (y + 64 > pageBottomLimit) {
    pdf.addPage();
    y = 40;
  }

  const totBoxW = 92;
  const totBoxX = rightX - totBoxW;
  const totLabelRightX = totBoxX - 8;
  const totRowH = 18;

  const drawTotalRow = (label, amountStr, rowY, highlighted) => {
    pdf.setFont("helvetica", "bold");
    pdf.setFontSize(9.5);
    pdf.setTextColor(51, 51, 51);
    pdf.text(label, totLabelRightX, rowY + 12.5, { align: "right" });

    pdf.setDrawColor(115, 147, 167);
    pdf.setLineWidth(0.6);
    if (highlighted) {
      pdf.setFillColor(15, 76, 92);
      pdf.rect(totBoxX, rowY, totBoxW, totRowH, "FD");
      pdf.setTextColor(255, 255, 255);
      pdf.setFont("helvetica", "bold");
    } else {
      pdf.setFillColor(255, 255, 255);
      pdf.rect(totBoxX, rowY, totBoxW, totRowH, "FD");
      pdf.setTextColor(51, 51, 51);
      pdf.setFont("helvetica", "normal");
    }
    pdf.text(amountStr, rightX - 6, rowY + 12.5, { align: "right" });
  };

  drawTotalRow("TOTAL", `$ ${Math.round(subtotal).toLocaleString("es-CO")}`, y, true);
  drawTotalRow("Descuento", `$ ${Math.round(totalDcto).toLocaleString("es-CO")}`, y + totRowH, false);
  drawTotalRow("TOTAL A PAGAR", `$ ${Math.round(totalPagar).toLocaleString("es-CO")}`, y + totRowH * 2, true);

  // Observaciones a la izquierda
  pdf.setFont("helvetica", "bold");
  pdf.setFontSize(9.75);
  pdf.setTextColor(15, 118, 110);
  pdf.text("Observaciones", marginX, y + 11);

  const rawObs = pdfSafeStr(docData.observaciones || docData.notes || "").toUpperCase();
  if (rawObs) {
    pdf.setFont("helvetica", "normal");
    pdf.setFontSize(8.25);
    pdf.setTextColor(85, 85, 85);
    const obsMaxW = totLabelRightX - marginX - 75;
    let obsY = y + 24;
    rawObs.split(/\r?\n/).forEach(paragraph => {
      if (paragraph.trim() === "") {
        obsY += 6;
        return;
      }
      const wrapped = pdf.splitTextToSize(paragraph, obsMaxW);
      wrapped.forEach(ln => {
        if (obsY > pageBottomLimit) {
          pdf.addPage();
          obsY = 44;
          pdf.setFont("helvetica", "normal");
          pdf.setFontSize(8.25);
          pdf.setTextColor(85, 85, 85);
        }
        pdf.text(ln, marginX, obsY);
        obsY += 10.5;
      });
    });
  }

  pdf.save(filename);
}

let isExportingFactura = false;

document.getElementById("form-facturacion").addEventListener("submit", async function(e) {
  e.preventDefault();
  if (isExportingFactura || isViewingFacturaReadOnly) return;
  
  if (facturacionItems.length === 0) {
    showCustomAlert("Debe agregar al menos un ítem al documento.");
    return;
  }
  
  const invalidItems = facturacionItems.filter(i => !i.desc || String(i.desc).trim() === "");
  if (invalidItems.length > 0) {
    showCustomAlert("Todos los ítems deben tener un producto seleccionado o una descripción diligenciada.");
    return;
  }

  const invalidDctoItem = facturacionItems.find(i => (Number(i.discount) || 0) > (Number(i.unitPrice) || 0));
  if (invalidDctoItem) {
    showCustomAlert(`El valor de descuento no puede superar el valor unitario en "${invalidDctoItem.desc}".`, "warning");
    return;
  }

  // IMPORTANTE: La edición SOLO ocurre cuando editingFacturaId fue cargado explícitamente por un Administrador.
  // Jamás se infiere edición buscando el consecutivo del DOM en State.facturacion (evita colisiones entre usuarios).
  const isEditingExisting = Boolean(editingFacturaId);

  if (isEditingExisting && (!State.activeUser || State.activeUser.role !== "Administrador")) {
    showCustomAlert("Solo un usuario con rol Administrador puede modificar o eliminar una Cotización, Pre-Factura o Factura.", "error");
    return;
  }

  if (!isEditingExisting && currentFacturaType === "Factura De Venta") {
    const hasRestrictedMe = facturacionItems.some(it => isMeOrAccesoriosProductDesc(it.desc));
    if (hasRestrictedMe) {
      showCustomAlert("No se puede realizar una Factura de Venta de productos ME o Accesorios ME en el módulo Facturación sin registrar primero la venta. Realice la salida en el módulo Ventas para generar la factura inmediatamente.", "error");
      return;
    }
  }

  const btnExportar = document.getElementById("btn-export-factura");
  const btnDeleteDoc = document.getElementById("btn-delete-factura-doc");
  const btnCancelEdit = document.getElementById("btn-cancel-edit-factura");
  const prevBtnHtml = btnExportar ? btnExportar.innerHTML : "";

  isExportingFactura = true;
  _activeTransactionalWrites++;
  if (btnExportar) {
    btnExportar.disabled = true;
    btnExportar.setAttribute("aria-busy", "true");
    btnExportar.innerHTML = `<svg class="spin" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg> Guardando y generando PDF...`;
  }
  if (btnDeleteDoc) btnDeleteDoc.disabled = true;
  if (btnCancelEdit) btnCancelEdit.disabled = true;

  const docTypeSaved = currentFacturaType;
  const fecha = document.getElementById("facturacion-fecha").value;
  const nombre = document.getElementById("facturacion-nombre").value.trim().toUpperCase();

  let totalPagar = 0;
  facturacionItems.forEach(item => {
    totalPagar += item.qty * (item.unitPrice - item.discount);
  });

  const baseDocPayload = {
    date: fecha,
    docType: docTypeSaved,
    client: nombre,
    nit: document.getElementById("facturacion-nit").value.trim().toUpperCase(),
    direccion: document.getElementById("facturacion-direccion").value.trim().toUpperCase(),
    telefono: document.getElementById("facturacion-telefono").value.trim(),
    departamento: document.getElementById("facturacion-departamento").value,
    ciudad: document.getElementById("facturacion-ciudad").value,
    correo: document.getElementById("facturacion-correo").value.trim().toUpperCase(),
    observaciones: document.getElementById("facturacion-observaciones").value.trim().toUpperCase(),
    items: facturacionItems.map(item => {
      const rType = inferFacturaItemRowType(item);
      return {
        rowType: rType,
        qty: Math.max(1, parseInt(item.qty, 10) || 1),
        desc: rType === "shipping" ? "Envío" : item.desc.trim().toUpperCase(),
        unitPrice: Number(item.unitPrice) || 0,
        discount: Number(item.discount) || 0
      };
    }),
    total: totalPagar
  };

  let persistedSuccess = false;
  try {
    let savedDoc = null;

    if (isEditingExisting) {
      const existingPrev = State.facturacion.find(f => f && f.id === editingFacturaId) || {};
      const editPayload = {
        ...existingPrev,
        ...baseDocPayload,
        id: editingFacturaId,
        _isEdit: true
      };
      const res = await fetch(`/api/facturacion/${encodeURIComponent(editingFacturaId)}`, {
        method: "PUT",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(editPayload)
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok) {
        showCustomAlert(resData.error || "No se pudo actualizar el documento en el servidor.", "error");
        return;
      }
      const { _isEdit, ...cleanSaved } = editPayload;
      savedDoc = cleanSaved;
    } else {
      if (!currentFacturaIdempotencyKey) {
        currentFacturaIdempotencyKey = generateIdempotencyKey();
      }
      const res = await fetch("/api/facturacion/create", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "X-Idempotency-Key": currentFacturaIdempotencyKey
        },
        body: JSON.stringify({
          idempotency_key: currentFacturaIdempotencyKey,
          document: baseDocPayload
        })
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 409) {
          currentFacturaIdempotencyKey = generateIdempotencyKey();
          await fetchInitialState(false);
          refreshFacturaConsecutivoPreview(currentFacturaType);
        }
        showCustomAlert(resData.error || "No fue posible registrar el documento. Intente nuevamente.", "error");
        return;
      }
      savedDoc = resData.document || { ...baseDocPayload, id: resData.id };
    }

    persistedSuccess = true;
    const assignedConsec = savedDoc.id;
    const consecEl = document.getElementById("facturacion-consecutivo");
    if (consecEl) consecEl.textContent = assignedConsec;
    updatePrintTemplate();

    upsertStateRecord("facturacion", savedDoc, "id");

    const docsMod = document.getElementById("module-documentos");
    if (docsMod && !docsMod.classList.contains("hidden")) {
      renderDocumentsHistory();
    }

    const filename = `${savedDoc.docType || docTypeSaved}_${assignedConsec}_${savedDoc.client || nombre}.pdf`;
    try {
      await exportFacturaVectorPDF(savedDoc, filename);
      resetFacturacionForm();
      if (isEditingExisting) {
        showCustomAlert(`✅ ${docTypeSaved} ${assignedConsec} actualizada y exportada como PDF con éxito.`);
      } else {
        showCustomAlert(`✅ ${docTypeSaved} ${assignedConsec} registrada y exportada como PDF con éxito.`);
      }
    } catch (pdfErr) {
      console.error("Error exportando PDF:", pdfErr);
      resetFacturacionForm();
      showCustomAlert(`⚠️ El documento ${assignedConsec} quedó guardado correctamente en base de datos, pero ocurrió un error al descargar el PDF. Puede exportarlo desde Documentos Creados.`);
    }
  } catch (netErr) {
    console.error("Error de red al guardar documento de facturación:", netErr);
    showCustomAlert("Error de conexión con el servidor. El botón se ha reactivado; puede reintentar de forma segura sin riesgo de duplicar el documento.", "error");
  } finally {
    _activeTransactionalWrites = Math.max(0, _activeTransactionalWrites - 1);
    isExportingFactura = false;
    if (!persistedSuccess) {
      if (btnExportar) {
        btnExportar.disabled = false;
        btnExportar.removeAttribute("aria-busy");
        btnExportar.innerHTML = prevBtnHtml;
        refreshIconsIn(btnExportar);
      }
      if (btnDeleteDoc) btnDeleteDoc.disabled = false;
      if (btnCancelEdit) btnCancelEdit.disabled = false;
    } else if (btnExportar) {
      btnExportar.removeAttribute("aria-busy");
    }
  }
});

// ==========================================================================
// LÓGICA DE CAMBIO Y RECUPERACIÓN DE CONTRASEÑA (CON FACTOR DE SEGURIDAD)
// ==========================================================================
function validateStrongPassword(pwd) {
  if (typeof pwd !== "string" || pwd.length < 8) {
    return "La contraseña debe tener mínimo 8 caracteres.";
  }
  if (!/[A-ZÁÉÍÓÚÑ]/.test(pwd)) {
    return "La contraseña debe incluir al menos una letra mayúscula.";
  }
  if (!/[a-záéíóúñ]/.test(pwd)) {
    return "La contraseña debe incluir al menos una letra minúscula.";
  }
  if (!/[0-9]/.test(pwd)) {
    return "La contraseña debe incluir al menos un número.";
  }
  if (!/[^A-Za-z0-9ÁÉÍÓÚÑáéíóúñ\s]/.test(pwd)) {
    return "La contraseña debe incluir al menos un carácter especial (ej. *, @, #, $, !).";
  }
  return "";
}

function updatePasswordChecklistUI(pwd) {
  const rules = [
    { id: "pwd-req-len", ok: typeof pwd === "string" && pwd.length >= 8 },
    { id: "pwd-req-upper", ok: /[A-ZÁÉÍÓÚÑ]/.test(pwd || "") },
    { id: "pwd-req-lower", ok: /[a-záéíóúñ]/.test(pwd || "") },
    { id: "pwd-req-num", ok: /[0-9]/.test(pwd || "") },
    { id: "pwd-req-spec", ok: /[^A-Za-z0-9ÁÉÍÓÚÑáéíóúñ\s]/.test(pwd || "") }
  ];
  rules.forEach(r => {
    const el = document.getElementById(r.id);
    if (el) {
      el.style.color = r.ok ? "#10b981" : "var(--text-muted)";
      el.style.fontWeight = r.ok ? "600" : "400";
    }
  });
}

let changePasswordModalMode = "login"; // "first-login" | "login" | "system"

function openChangePasswordModal(options = {}) {
  const modal = document.getElementById("modal-change-password");
  if (!modal) return;

  changePasswordModalMode = options.mode || "login";
  const titleEl = document.getElementById("modal-change-pwd-title");
  const subtitleEl = document.getElementById("modal-change-pwd-subtitle");
  const closeBtn = document.getElementById("btn-close-change-password");
  const identityInput = document.getElementById("change-pwd-identity");
  const currentInput = document.getElementById("change-pwd-current");
  const newInput = document.getElementById("change-pwd-new");
  const confirmInput = document.getElementById("change-pwd-confirm");
  const alertEl = document.getElementById("change-pwd-alert");

  const form = document.getElementById("form-change-password");
  if (form) form.reset();
  if (alertEl) alertEl.classList.add("hidden");
  updatePasswordChecklistUI("");

  if (changePasswordModalMode === "first-login") {
    if (titleEl) titleEl.textContent = "Cambio de Contraseña Obligatorio";
    if (subtitleEl) {
      subtitleEl.textContent = "Ha iniciado sesión con la contraseña por defecto (2026TyM*). Por seguridad, debe establecer su nueva contraseña personal antes de continuar.";
    }
    if (closeBtn) closeBtn.classList.add("hidden");
    if (identityInput) {
      identityInput.value = options.identity || "";
      identityInput.readOnly = true;
    }
    if (currentInput) {
      currentInput.value = options.currentPassword || "2026TyM*";
      currentInput.readOnly = true;
    }
  } else if (changePasswordModalMode === "system") {
    if (titleEl) titleEl.textContent = "Cambiar Mi Contraseña";
    if (subtitleEl) {
      subtitleEl.textContent = "Actualice su contraseña de acceso en cualquier momento.";
    }
    if (closeBtn) closeBtn.classList.remove("hidden");
    if (identityInput) {
      identityInput.value = (State.activeUser && (State.activeUser.username || State.activeUser.email)) || "";
      identityInput.readOnly = true;
    }
    if (currentInput) {
      currentInput.value = "";
      currentInput.readOnly = false;
    }
  } else {
    if (titleEl) titleEl.textContent = "Cambiar Contraseña";
    if (subtitleEl) {
      subtitleEl.textContent = "Ingrese su usuario o correo, su contraseña actual y la nueva contraseña que desea establecer.";
    }
    if (closeBtn) closeBtn.classList.remove("hidden");
    if (identityInput) {
      const loginEmailVal = document.getElementById("login-email") ? document.getElementById("login-email").value.trim() : "";
      identityInput.value = options.identity || loginEmailVal || "";
      identityInput.readOnly = false;
    }
    if (currentInput) {
      currentInput.value = "";
      currentInput.readOnly = false;
    }
  }

  if (newInput) newInput.value = "";
  if (confirmInput) confirmInput.value = "";

  modal.classList.remove("hidden");
  if (window.lucide) lucide.createIcons();
}

const changePwdNewInput = document.getElementById("change-pwd-new");
if (changePwdNewInput) {
  changePwdNewInput.addEventListener("input", function() {
    updatePasswordChecklistUI(this.value);
  });
}

const btnLoginChangePwd = document.getElementById("btn-login-change-password");
if (btnLoginChangePwd) {
  btnLoginChangePwd.addEventListener("click", function(e) {
    e.preventDefault();
    openChangePasswordModal({ mode: "login" });
  });
}

const btnSystemChangePwd = document.getElementById("btn-system-change-password");
if (btnSystemChangePwd) {
  btnSystemChangePwd.addEventListener("click", function(e) {
    e.preventDefault();
    openChangePasswordModal({ mode: "system" });
  });
}

const btnCloseChangePwd = document.getElementById("btn-close-change-password");
if (btnCloseChangePwd) {
  btnCloseChangePwd.addEventListener("click", function() {
    if (changePasswordModalMode === "first-login") return;
    document.getElementById("modal-change-password").classList.add("hidden");
  });
}

const formChangePassword = document.getElementById("form-change-password");
if (formChangePassword) {
  formChangePassword.addEventListener("submit", async function(e) {
    e.preventDefault();
    const identity = document.getElementById("change-pwd-identity").value.trim();
    const currentPassword = document.getElementById("change-pwd-current").value;
    const newPassword = document.getElementById("change-pwd-new").value;
    const confirmPassword = document.getElementById("change-pwd-confirm").value;
    const alertEl = document.getElementById("change-pwd-alert");
    const submitBtn = document.getElementById("btn-submit-change-password");

    const showPwdAlert = (msg, isSuccess = false) => {
      if (!alertEl) return;
      alertEl.className = isSuccess ? "alert alert-success" : "alert alert-danger";
      alertEl.style.background = isSuccess ? "#f0fdf4" : "#fef2f2";
      alertEl.style.color = isSuccess ? "#166534" : "#991b1b";
      alertEl.style.border = isSuccess ? "1px solid #dcfce7" : "1px solid #fee2e2";
      alertEl.textContent = msg;
      alertEl.classList.remove("hidden");
    };

    if (!identity || !currentPassword || !newPassword || !confirmPassword) {
      showPwdAlert("⚠️ Todos los campos son obligatorios.");
      return;
    }

    if (newPassword !== confirmPassword) {
      showPwdAlert("❌ La nueva contraseña y su confirmación no coinciden.");
      return;
    }

    const pwdError = validateStrongPassword(newPassword);
    if (pwdError) {
      showPwdAlert("❌ " + pwdError);
      return;
    }

    if (newPassword === "2026TyM*") {
      showPwdAlert("❌ La nueva contraseña no puede ser la contraseña por defecto (2026TyM*).");
      return;
    }

    if (newPassword === currentPassword) {
      showPwdAlert("❌ La nueva contraseña debe ser diferente a la contraseña actual.");
      return;
    }

    if (submitBtn) submitBtn.disabled = true;

    try {
      const res = await fetch("/api/auth/change-password", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          identity: identity,
          current_password: currentPassword,
          new_password: newPassword
        })
      });

      const data = await res.json();
      if (!res.ok) {
        showPwdAlert("❌ " + (data.error || "No fue posible cambiar la contraseña."));
        if (submitBtn) submitBtn.disabled = false;
        return;
      }

      // Actualizar estado en memoria si el usuario ya está cargado
      if (data.user) {
        const idx = State.users.findIndex(u => u.email && u.email.toLowerCase() === data.user.email.toLowerCase());
        if (idx > -1) {
          State.users[idx] = data.user;
        }
        if (State.activeUser && State.activeUser.email && State.activeUser.email.toLowerCase() === data.user.email.toLowerCase()) {
          State.activeUser = data.user;
        }
        if (previousStateSnapshot && Array.isArray(previousStateSnapshot.users)) {
          const snapIdx = previousStateSnapshot.users.findIndex(u => u.email && u.email.toLowerCase() === data.user.email.toLowerCase());
          if (snapIdx > -1) {
            previousStateSnapshot.users[snapIdx] = JSON.parse(JSON.stringify(data.user));
          }
        }
      }

      showPwdAlert("✅ Contraseña actualizada exitosamente.", true);

      setTimeout(async () => {
        document.getElementById("modal-change-password").classList.add("hidden");
        if (submitBtn) submitBtn.disabled = false;
        if (changePasswordModalMode === "first-login") {
          await fetchInitialState(true);
        } else if (changePasswordModalMode === "login") {
          const loginPwdInput = document.getElementById("login-password");
          if (loginPwdInput) loginPwdInput.value = "";
        }
      }, 900);
    } catch (err) {
      console.error("Error al cambiar contraseña:", err);
      showPwdAlert("❌ Error de conexión con el servidor.");
      if (submitBtn) submitBtn.disabled = false;
    }
  });
}

const recoveryModal = document.getElementById("modal-recovery");
const forgotPasswordBtn = document.getElementById("btn-forgot-password");
const closeRecoveryBtn = document.getElementById("btn-close-recovery");
const recoveryForm = document.getElementById("form-recovery");
const recoveryIdentity = document.getElementById("recovery-identity");
const recoveryResult = document.getElementById("recovery-result");
const adminResetFields = document.getElementById("admin-reset-fields");
const recoveryAdminKey = document.getElementById("recovery-admin-key");
const recoveryNewPassword = document.getElementById("recovery-new-password");
const submitRecoveryBtn = document.getElementById("btn-submit-recovery");

let recoveryTargetUser = null;

if (forgotPasswordBtn) {
  forgotPasswordBtn.onclick = function(e) {
    e.preventDefault();
    recoveryTargetUser = null;
    recoveryForm.reset();
    recoveryResult.classList.add("hidden");
    recoveryResult.className = "alert hidden";
    adminResetFields.classList.add("hidden");
    submitRecoveryBtn.textContent = "Verificar Usuario";
    submitRecoveryBtn.style.display = "block";
    recoveryModal.classList.remove("hidden");
    lucide.createIcons();
  };
}

if (closeRecoveryBtn) {
  closeRecoveryBtn.onclick = function() {
    recoveryModal.classList.add("hidden");
  };
}

if (recoveryForm) {
  recoveryForm.onsubmit = function(e) {
    e.preventDefault();
    
    // Si aún no hemos verificado el usuario
    if (!recoveryTargetUser) {
      const identity = recoveryIdentity.value.trim().toLowerCase();
      const user = State.users.find(u => 
        (u.email && u.email.toLowerCase() === identity) || 
        (u.username && u.username.toLowerCase() === identity)
      );
      
      if (!user) {
        recoveryResult.className = "alert alert-danger";
        recoveryResult.style.background = "#fef2f2";
        recoveryResult.style.color = "#991b1b";
        recoveryResult.style.border = "1px solid #fee2e2";
        recoveryResult.textContent = "⚠️ Usuario o correo no encontrado.";
        recoveryResult.classList.remove("hidden");
        return;
      }
      
      recoveryTargetUser = user;
      
      const isAdmin = user.role === "Administrador" || user.username === "admin" || user.email === "operaciones@tecnologiaymovilidad.com";
      
      if (isAdmin) {
        recoveryResult.className = "alert alert-warning";
        recoveryResult.style.background = "#fffbef";
        recoveryResult.style.color = "#854d0e";
        recoveryResult.style.border = "1px solid #fef08a";
        recoveryResult.innerHTML = "🔑 Para restablecer la contraseña de Administrador, por favor ingrese la Clave de Seguridad de Emergencia y su nueva contraseña.";
        recoveryResult.classList.remove("hidden");
        adminResetFields.classList.remove("hidden");
        submitRecoveryBtn.textContent = "Restablecer Contraseña";
      } else {
        recoveryResult.className = "alert alert-info";
        recoveryResult.style.background = "#f0f9ff";
        recoveryResult.style.color = "#0369a1";
        recoveryResult.style.border = "1px solid #e0f2fe";
        recoveryResult.innerHTML = "ℹ️ Puede cambiar su contraseña haciendo clic en <strong>Cambiar contraseña</strong> en la pantalla de inicio de sesión, o contactar al Administrador en <strong>operaciones@tecnologiaymovilidad.com</strong>.";
        recoveryResult.classList.remove("hidden");
        submitRecoveryBtn.style.display = "none";
      }
    } else {
      // Si ya verificamos y es Administrador, procedemos a restablecer
      const safetyKey = recoveryAdminKey.value.trim();
      const newPass = recoveryNewPassword.value;
      
      // Claves válidas: TM2026* o RECOVERY360 o Admin360*Recovery
      const validKeys = ["TM2026*", "RECOVERY360", "Admin360*Recovery"];
      if (!validKeys.includes(safetyKey)) {
        recoveryResult.className = "alert alert-danger";
        recoveryResult.style.background = "#fef2f2";
        recoveryResult.style.color = "#991b1b";
        recoveryResult.style.border = "1px solid #fee2e2";
        recoveryResult.textContent = "❌ Clave de Seguridad de Emergencia incorrecta.";
        return;
      }
      
      const pwdErr = validateStrongPassword(newPass);
      if (pwdErr) {
        recoveryResult.className = "alert alert-danger";
        recoveryResult.style.background = "#fef2f2";
        recoveryResult.style.color = "#991b1b";
        recoveryResult.style.border = "1px solid #fee2e2";
        recoveryResult.textContent = "❌ " + pwdErr;
        return;
      }
      
      // Actualizar contraseña
      recoveryTargetUser.password = newPass;
      recoveryTargetUser.mustChangePassword = false;
      localStorage.setItem("inv360_admin_password_set", "true");
      State.save();
      
      recoveryResult.className = "alert alert-success";
      recoveryResult.style.background = "#f0fdf4";
      recoveryResult.style.color = "#166534";
      recoveryResult.style.border = "1px solid #dcfce7";
      recoveryResult.textContent = "✅ Contraseña de Administrador restablecida con éxito.";
      adminResetFields.classList.add("hidden");
      submitRecoveryBtn.style.display = "none";
      
      setTimeout(() => {
        recoveryModal.classList.add("hidden");
      }, 2000);
    }
  };
}

// --- COMPONENTE REUTILIZABLE: DROPDOWN CON CHECKBOXES PARA SELECT MULTIPLE ---
function syncCustomMultiSelect(selectEl) {
  if (!selectEl) return;
  const selectId = selectEl.id;
  if (!selectId) return;
  const defaultLabel = selectEl.getAttribute("data-placeholder") || "Todos";

  selectEl.style.display = "none";

  const parent = selectEl.parentElement;
  if (parent) {
    parent.style.position = "relative";
  }

  let wrapper = document.getElementById(`${selectId}-dropdown-wrapper`);
  let btn, lbl, menu;

  if (!wrapper) {
    wrapper = document.createElement("div");
    wrapper.id = `${selectId}-dropdown-wrapper`;
    wrapper.style.position = "relative";
    wrapper.style.width = "100%";

    btn = document.createElement("button");
    btn.type = "button";
    btn.id = `${selectId}-dropdown-btn`;
    btn.className = "custom-dropdown-btn";
    btn.innerHTML = `
      <span id="${selectId}-dropdown-label" style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap;">${defaultLabel}</span>
      <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="width: 16px; height: 16px; color: var(--text-muted); flex-shrink: 0;"><path d="m6 9 6 6 6-6"/></svg>
    `;

    menu = document.createElement("div");
    menu.id = `${selectId}-dropdown-menu`;
    menu.className = "custom-dropdown-menu hidden";
    menu.style.cssText = "position: absolute; top: calc(100% + 4px); left: 0; width: 100%; min-width: min(190px, calc(100vw - 32px)); max-width: calc(100vw - 28px); background-color: var(--bg-secondary); color: var(--text-main); border: 1px solid var(--border-color); border-radius: var(--radius-md); padding: 12px; max-height: 250px; overflow-y: auto; z-index: 999; box-shadow: 0 10px 15px -3px rgba(0,0,0,0.1), 0 4px 6px -4px rgba(0,0,0,0.1);";

    wrapper.appendChild(btn);
    wrapper.appendChild(menu);
    selectEl.insertAdjacentElement("afterend", wrapper);

    btn.onclick = (e) => {
      e.stopPropagation();
      const wasHidden = menu.classList.contains("hidden");
      document.querySelectorAll(".custom-dropdown-menu, #docs-pve-filter-menu").forEach(m => m.classList.add("hidden"));
      if (wasHidden) {
        menu.style.left = "0";
        menu.style.right = "auto";
        menu.classList.remove("hidden");
        const rect = menu.getBoundingClientRect();
        if (rect.right > window.innerWidth - 12) {
          menu.style.left = "auto";
          menu.style.right = "0";
        }
      }
    };

    menu.onclick = (e) => {
      e.stopPropagation();
    };
  } else {
    btn = document.getElementById(`${selectId}-dropdown-btn`);
    menu = document.getElementById(`${selectId}-dropdown-menu`);
  }

  lbl = document.getElementById(`${selectId}-dropdown-label`);

  const options = Array.from(selectEl.options);
  if (options.length === 0) {
    menu.innerHTML = `<div style="font-size: 13px; color: var(--text-muted);">Sin opciones</div>`;
    if (lbl) lbl.textContent = defaultLabel;
    return;
  }

  let html = `<label style="display:flex; align-items:center; gap:8px; font-size:13px; margin-bottom:6px; cursor:pointer;"><input type="checkbox" id="${selectId}-check-all" style="width:auto; margin:0;"> <b>Seleccionar Todos</b></label><hr style="margin: 6px 0; border-color: var(--border-color);">`;
  options.forEach((opt, idx) => {
    const escapedVal = String(opt.value).replace(/"/g, "&quot;");
    html += `<label style="display:flex; align-items:center; gap:8px; font-size:13px; margin-bottom:4px; cursor:pointer;">
               <input type="checkbox" class="custom-multi-item-check" data-opt-index="${idx}" value="${escapedVal}" ${opt.selected ? "checked" : ""} style="width:auto; margin:0; flex-shrink:0;">
               <span style="line-height:1.25;">${opt.textContent}</span>
             </label>`;
  });
  menu.innerHTML = html;

  const allCheck = document.getElementById(`${selectId}-check-all`);
  const itemChecks = menu.querySelectorAll(".custom-multi-item-check");

  function updateLabelAndSyncState(triggerChange = false) {
    const checkedBoxes = Array.from(itemChecks).filter(c => c.checked);
    itemChecks.forEach(c => {
      const idx = parseInt(c.getAttribute("data-opt-index"), 10);
      if (selectEl.options[idx]) {
        selectEl.options[idx].selected = c.checked;
      }
    });

    if (allCheck) {
      allCheck.checked = checkedBoxes.length === itemChecks.length && itemChecks.length > 0;
      allCheck.indeterminate = checkedBoxes.length > 0 && checkedBoxes.length < itemChecks.length;
    }

    if (lbl) {
      if (checkedBoxes.length === 0) {
        lbl.textContent = defaultLabel;
      } else if (checkedBoxes.length === 1) {
        const idx = parseInt(checkedBoxes[0].getAttribute("data-opt-index"), 10);
        lbl.textContent = selectEl.options[idx] ? selectEl.options[idx].textContent : checkedBoxes[0].value;
      } else if (checkedBoxes.length === itemChecks.length) {
        lbl.textContent = defaultLabel;
      } else {
        lbl.textContent = `${checkedBoxes.length} seleccionados`;
      }
    }

    if (triggerChange) {
      selectEl.dispatchEvent(new Event("change", { bubbles: true }));
    }
  }

  if (allCheck) {
    allCheck.onchange = (e) => {
      const isChecked = e.target.checked;
      itemChecks.forEach(c => { c.checked = isChecked; });
      updateLabelAndSyncState(true);
    };
  }

  itemChecks.forEach(c => {
    c.onchange = () => {
      updateLabelAndSyncState(true);
    };
  });

  updateLabelAndSyncState(false);
}

function syncAllCustomMultiSelects() {
  document.querySelectorAll("select.custom-select-multi").forEach(sel => {
    syncCustomMultiSelect(sel);
  });
}

document.addEventListener("click", (e) => {
  document.querySelectorAll(".custom-dropdown-menu").forEach(menu => {
    if (!menu.classList.contains("hidden")) {
      const wrapper = menu.parentElement;
      if (wrapper && !wrapper.contains(e.target)) {
        menu.classList.add("hidden");
      }
    }
  });
});

document.addEventListener("DOMContentLoaded", () => {
  refreshIconsIn(document.getElementById("login-container"));
  const scheduleIdle = window.requestIdleCallback || ((cb) => setTimeout(cb, 250));
  scheduleIdle(() => {
    syncAllCustomMultiSelects();
  });
});

// --- MODULO: INFORMACIÓN PRODUCTOS ---
function initInfoProductosModule() {
  const tableBody = document.querySelector("#table-info-productos tbody");
  if (!tableBody) return; // Prevent errors if DOM is not ready
  const searchInput = document.getElementById("info-prod-search");
  const categorySelect = document.getElementById("info-prod-category");
  const productSelect = document.getElementById("info-prod-select");
  const saveBtn = document.getElementById("btn-save-info-productos");
  const clearBtn = document.getElementById("btn-clear-info-prod-filters");

  function populateFilters() {
    const selectedCats = Array.from(categorySelect.selectedOptions).map(o => o.value);
    const prevSelectedProds = Array.from(productSelect.selectedOptions).map(o => o.value);
    let filteredProds = State.products;
    if (selectedCats.length > 0) {
      filteredProds = State.products.filter(p => selectedCats.includes(p.category));
    }
    const sortedProds = [...filteredProds].sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
    let prodOptions = "";
    sortedProds.forEach(p => {
      const isSel = prevSelectedProds.includes(p.sku) ? "selected" : "";
      prodOptions += `<option value="${p.sku}" ${isSel}>${p.name}</option>`;
    });
    productSelect.innerHTML = prodOptions;
    syncAllCustomMultiSelects();
  }

  function renderTable() {
    tableBody.innerHTML = "";
    const searchStr = (searchInput.value || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    
    const getSelected = (select) => Array.from(select.selectedOptions).map(o => o.value);
    const selCats = getSelected(categorySelect);
    const selProds = getSelected(productSelect);

    const sortedProds = [...State.products].sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
    let filtered = sortedProds.filter(p => {
      const pName = p.name.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
      if (searchStr && !pName.includes(searchStr)) return false;
      if (selCats.length > 0 && !selCats.includes(p.category)) return false;
      if (selProds.length > 0 && !selProds.includes(p.sku)) return false;
      return true;
    });

    filtered.forEach(p => {
      const priceStr = p.price ? parseInt(p.price, 10).toLocaleString("es-CO") : "";
      const wVal = p.warrantyValue || "";
      const wUnit = p.warrantyUnit || "Meses";
      
      const tr = document.createElement("tr");
      tr.innerHTML = `
        <td style="vertical-align: middle;">${p.name}</td>
        <td style="vertical-align: middle;">${p.category}</td>
        <td>
          <input type="text" class="form-control form-control-sm info-prod-price-input" 
            data-sku="${p.sku}" value="${priceStr}" placeholder="Ej. 150.000" style="text-align: right;">
        </td>
        <td>
          <input type="number" class="form-control form-control-sm info-prod-warranty-input" 
            data-sku="${p.sku}" value="${wVal}" placeholder="Ej. 12" min="0">
        </td>
        <td>
          <select class="form-control form-control-sm info-prod-unit-select" data-sku="${p.sku}">
            <option value="Meses" ${wUnit === 'Meses' ? 'selected' : ''}>Meses</option>
            <option value="Años" ${wUnit === 'Años' ? 'selected' : ''}>Años</option>
          </select>
        </td>
      `;
      tableBody.appendChild(tr);
    });

    document.querySelectorAll(".info-prod-price-input").forEach(input => {
      input.addEventListener("input", function() {
        let val = this.value.replace(/\D/g, "");
        if (val !== "") {
          this.value = parseInt(val, 10).toLocaleString("es-CO");
        } else {
          this.value = "";
        }
      });
    });
  }

  searchInput.addEventListener("input", renderTable);
  categorySelect.addEventListener("change", function() {
    populateFilters();
    renderTable();
  });
  productSelect.addEventListener("change", renderTable);

  if (clearBtn) {
    clearBtn.addEventListener("click", function() {
      searchInput.value = "";
      
      // Limpiar multiselects deseleccionando todas las opciones
      Array.from(categorySelect.options).forEach(o => o.selected = false);
      populateFilters();
      Array.from(productSelect.options).forEach(o => o.selected = false);
      syncAllCustomMultiSelects();
      
      renderTable();
    });
  }

  saveBtn.addEventListener("click", function() {
    const priceInputs = document.querySelectorAll(".info-prod-price-input");
    const warrantyInputs = document.querySelectorAll(".info-prod-warranty-input");
    const unitSelects = document.querySelectorAll(".info-prod-unit-select");

    priceInputs.forEach(input => {
      const psku = input.getAttribute("data-sku");
      const p = State.products.find(x => x.sku === psku);
      if(p) {
        p.price = input.value.replace(/\D/g, "");
      }
    });

    warrantyInputs.forEach(input => {
      const psku = input.getAttribute("data-sku");
      const p = State.products.find(x => x.sku === psku);
      if(p) {
        p.warrantyValue = input.value;
      }
    });

    unitSelects.forEach(select => {
      const psku = select.getAttribute("data-sku");
      const p = State.products.find(x => x.sku === psku);
      if(p) {
        p.warrantyUnit = select.value;
      }
    });

    State.save();
    showCustomAlert("Información de productos guardada correctamente.");
  });

  const navBtn = document.querySelector(".sidebar-nav .nav-item[data-target='module-info-productos']");
  if(navBtn) {
    navBtn.addEventListener("click", function() {
      populateFilters();
      renderTable();
    });
  }
}


function showCustomAlert(msg, type = "info") {
  const modal = document.getElementById("modal-custom-alert");
  if (!modal) {
    window.alert(msg);
    return;
  }
  
  const iconEl = document.getElementById("modal-custom-alert-icon");
  const titleEl = document.getElementById("modal-custom-alert-title");
  
  let detectedType = type;
  if (msg.includes("éxito") || msg.includes("xito") || msg.includes("✅")) {
    detectedType = "success";
  } else if (msg.includes("Error") || msg.includes("❌")) {
    detectedType = "error";
  } else if (msg.includes("⚠️") || msg.includes("ADVERTENCIA")) {
    detectedType = "warning";
  }

  iconEl.innerHTML = "";
  if (detectedType === "success") {
    iconEl.innerHTML = '<i data-lucide="check-circle" style="color: var(--success); width: 24px; height: 24px;"></i>';
    titleEl.textContent = "Éxito";
  } else if (detectedType === "error") {
    iconEl.innerHTML = '<i data-lucide="x-circle" style="color: var(--danger); width: 24px; height: 24px;"></i>';
    titleEl.textContent = "Error";
  } else if (detectedType === "warning") {
    iconEl.innerHTML = '<i data-lucide="alert-triangle" style="color: var(--warning); width: 24px; height: 24px;"></i>';
    titleEl.textContent = "Advertencia";
  } else {
    iconEl.innerHTML = '<i data-lucide="info" style="color: var(--primary); width: 24px; height: 24px;"></i>';
    titleEl.textContent = "Información";
  }
  
  // Clean up emojis if desired
  let cleanMsg = msg.replace(/[✅⚠️❌🚨]/g, '').trim();
  
  document.getElementById("modal-custom-alert-msg").textContent = cleanMsg;
  if (typeof lucide !== 'undefined') lucide.createIcons();
  modal.classList.remove("hidden");
}

function showCustomConfirm(msg) {
  return new Promise((resolve) => {
    const modal = document.getElementById("modal-custom-confirm");
    if (!modal) {
      resolve(window.confirm(msg));
      return;
    }
    
    let cleanMsg = msg.replace(/[✅⚠️❌🚨]/g, '').trim();
    document.getElementById("modal-custom-confirm-msg").textContent = cleanMsg;
    modal.classList.remove("hidden");
    
    const btnYes = document.getElementById("btn-custom-confirm-yes");
    const btnNo = document.getElementById("btn-custom-confirm-no");
    
    const onConfirm = () => {
      cleanup();
      resolve(true);
    };
    
    const onCancel = () => {
      cleanup();
      resolve(false);
    };
    
    const cleanup = () => {
      btnYes.removeEventListener("click", onConfirm);
      btnNo.removeEventListener("click", onCancel);
      modal.classList.add("hidden");
    };
    
    btnYes.addEventListener("click", onConfirm);
    btnNo.addEventListener("click", onCancel);
  });
}

// ==========================================================================
// MENÚ LATERAL AUTO-OCULTABLE (ACTIVACIÓN AL ACERCAR PUNTERO A LA IZQUIERDA)
// ==========================================================================
let _sidebarHideTimer = null;
let _sidebarAutoHideEnabled = localStorage.getItem("inv360_sidebar_autohide") !== "false";

function collapseSidebarIfAutoHide(delayMs = 220) {
  const appContainer = document.getElementById("app-container");
  const sidebar = document.getElementById("app-sidebar");
  const backdrop = document.getElementById("sidebar-backdrop");
  if (!appContainer || !sidebar) return;
  const isCompactViewport = window.innerWidth <= 1024;
  if (!_sidebarAutoHideEnabled && !isCompactViewport) return;
  if (_sidebarHideTimer) clearTimeout(_sidebarHideTimer);
  _sidebarHideTimer = setTimeout(() => {
    if (_sidebarAutoHideEnabled || window.innerWidth <= 1024) {
      sidebar.classList.add("sidebar-collapsed");
      if (backdrop) backdrop.classList.add("hidden");
    }
  }, delayMs);
}

function syncFacturaPreviewScale() {
  const panel = document.getElementById("factura-preview-panel");
  const viewport = document.getElementById("factura-preview-viewport");
  const tpl = document.getElementById("factura-print-template");
  if (!panel || !viewport || !tpl) return;

  const mod = document.getElementById("module-facturacion");
  if (mod && mod.classList.contains("hidden")) return;

  const isStacked = window.innerWidth <= 1220;
  let availableWidth = 520;
  if (isStacked) {
    const panelStyles = window.getComputedStyle(panel);
    const padX = (parseFloat(panelStyles.paddingLeft) || 0) + (parseFloat(panelStyles.paddingRight) || 0);
    const measured = panel.clientWidth - padX;
    if (measured > 120) {
      availableWidth = Math.min(520, measured);
    }
  }

  const scale = Math.min(0.637, availableWidth / 816);
  const scaledW = Math.round(816 * scale);
  const scaledH = Math.round(1056 * scale);

  viewport.style.width = `${scaledW}px`;
  viewport.style.height = `${scaledH}px`;
  tpl.style.transform = `scale(${scale.toFixed(4)})`;
}

function syncRotuloPreviewScale() {
  const stage = document.getElementById("rotulo-preview-stage");
  const scaler = document.getElementById("rotulo-visual-scaler");
  const container = document.getElementById("rotulo-pdf-container");
  if (!stage || !scaler || !container) return;

  const mod = document.getElementById("module-rotulos");
  if (mod && mod.classList.contains("hidden")) return;

  const nativeW = parseFloat(container.style.width) || 550;
  const nativeH = parseFloat(container.style.height) || 550;

  const stageStyles = window.getComputedStyle(stage);
  const padX = (parseFloat(stageStyles.paddingLeft) || 0) + (parseFloat(stageStyles.paddingRight) || 0);
  const availableW = Math.max(200, stage.clientWidth - padX - 4);

  const scale = availableW < nativeW ? (availableW / nativeW) : 1;
  scaler.style.width = `${Math.round(nativeW * scale)}px`;
  scaler.style.height = `${Math.round(nativeH * scale)}px`;
  container.style.transformOrigin = "top left";
  container.style.transform = scale < 0.999 ? `scale(${scale.toFixed(4)})` : "none";
}

function initResponsivePreviewScalers() {
  if (window._inv360ResponsiveScalersBound) return;
  window._inv360ResponsiveScalersBound = true;

  const runScalers = () => {
    syncFacturaPreviewScale();
    syncRotuloPreviewScale();
  };

  window.addEventListener("resize", () => {
    requestAnimationFrame(runScalers);
  }, { passive: true });

  if (typeof ResizeObserver !== "undefined") {
    const ro = new ResizeObserver(() => {
      requestAnimationFrame(runScalers);
    });
    const facPanel = document.getElementById("factura-preview-panel");
    const rotStage = document.getElementById("rotulo-preview-stage");
    if (facPanel) ro.observe(facPanel);
    if (rotStage) ro.observe(rotStage);
  }

  // Soporte táctil para abrir/cerrar el widget de resumen en cabecera
  const summaryWidget = document.getElementById("summary-widget");
  if (summaryWidget && !summaryWidget.dataset.touchBound) {
    summaryWidget.dataset.touchBound = "true";
    summaryWidget.addEventListener("click", (e) => {
      e.stopPropagation();
      summaryWidget.classList.toggle("dropdown-open");
    });
    document.addEventListener("click", (e) => {
      if (!summaryWidget.contains(e.target)) {
        summaryWidget.classList.remove("dropdown-open");
      }
    });
  }

  requestAnimationFrame(runScalers);
}

function initAutoHideSidebar() {
  const appContainer = document.getElementById("app-container");
  const sidebar = document.getElementById("app-sidebar");
  const edgeTrigger = document.getElementById("sidebar-edge-trigger");
  const pinBtn = document.getElementById("btn-toggle-sidebar-autohide");
  const mobileMenuBtn = document.getElementById("btn-mobile-menu-toggle");
  const backdrop = document.getElementById("sidebar-backdrop");
  initResponsivePreviewScalers();
  if (!appContainer || !sidebar || sidebar.dataset.autohideBound === "true") return;
  sidebar.dataset.autohideBound = "true";

  const syncBackdropState = () => {
    if (!backdrop) return;
    const isOpen = !sidebar.classList.contains("sidebar-collapsed");
    const isCompact = window.innerWidth <= 1024;
    backdrop.classList.toggle("hidden", !(isCompact && isOpen));
  };

  const syncSidebarMode = (initialCollapse = false) => {
    const isCompact = window.innerWidth <= 1024;
    appContainer.classList.toggle("sidebar-autohide", _sidebarAutoHideEnabled);
    if (pinBtn) {
      pinBtn.classList.toggle("active", _sidebarAutoHideEnabled);
      pinBtn.title = _sidebarAutoHideEnabled
        ? "Ocultación automática activa (clic para mantener fijo)"
        : "Menú fijo (clic para activar ocultación automática)";
    }
    if (isCompact) {
      if (initialCollapse) sidebar.classList.add("sidebar-collapsed");
    } else if (_sidebarAutoHideEnabled) {
      if (initialCollapse) sidebar.classList.add("sidebar-collapsed");
    } else {
      if (_sidebarHideTimer) clearTimeout(_sidebarHideTimer);
      sidebar.classList.remove("sidebar-collapsed");
    }
    syncBackdropState();
  };

  const revealSidebar = () => {
    if (_sidebarHideTimer) {
      clearTimeout(_sidebarHideTimer);
      _sidebarHideTimer = null;
    }
    sidebar.classList.remove("sidebar-collapsed");
    syncBackdropState();
  };

  const hideSidebarImmediate = () => {
    if (_sidebarHideTimer) {
      clearTimeout(_sidebarHideTimer);
      _sidebarHideTimer = null;
    }
    sidebar.classList.add("sidebar-collapsed");
    syncBackdropState();
  };

  if (mobileMenuBtn) {
    mobileMenuBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (sidebar.classList.contains("sidebar-collapsed")) {
        revealSidebar();
      } else {
        hideSidebarImmediate();
      }
    });
  }

  if (backdrop) {
    backdrop.addEventListener("click", hideSidebarImmediate);
  }

  if (edgeTrigger) {
    edgeTrigger.addEventListener("mouseenter", revealSidebar);
    edgeTrigger.addEventListener("mousemove", revealSidebar);
    edgeTrigger.addEventListener("click", revealSidebar);
  }

  sidebar.addEventListener("mouseenter", () => {
    if (window.innerWidth > 1024) revealSidebar();
  });
  sidebar.addEventListener("mouseleave", (e) => {
    if (window.innerWidth <= 1024 || !_sidebarAutoHideEnabled) return;
    if (edgeTrigger && e.relatedTarget && edgeTrigger.contains(e.relatedTarget)) return;
    collapseSidebarIfAutoHide(240);
  });

  // Respaldo global cuando el puntero toca los primeros 10px del borde izquierdo (escritorio)
  document.addEventListener("mousemove", (e) => {
    if (window.innerWidth <= 1024 || !_sidebarAutoHideEnabled) return;
    if (e.clientX <= 10 && sidebar.classList.contains("sidebar-collapsed")) {
      revealSidebar();
    }
  }, { passive: true });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && window.innerWidth <= 1024 && !sidebar.classList.contains("sidebar-collapsed")) {
      hideSidebarImmediate();
    }
  });

  let _lastWasCompact = window.innerWidth <= 1024;
  window.addEventListener("resize", () => {
    const nowCompact = window.innerWidth <= 1024;
    if (nowCompact !== _lastWasCompact) {
      _lastWasCompact = nowCompact;
      if (nowCompact) {
        sidebar.classList.add("sidebar-collapsed");
      } else if (!_sidebarAutoHideEnabled) {
        sidebar.classList.remove("sidebar-collapsed");
      }
    }
    syncBackdropState();
  }, { passive: true });

  if (pinBtn) {
    pinBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (window.innerWidth <= 1024) {
        hideSidebarImmediate();
        return;
      }
      _sidebarAutoHideEnabled = !_sidebarAutoHideEnabled;
      localStorage.setItem("inv360_sidebar_autohide", String(_sidebarAutoHideEnabled));
      syncSidebarMode(false);
    });
  }

  syncSidebarMode(true);
}

// ==========================================================================
// MÓDULO DE CONTROL DE PRODUCTOS DE BAJA ROTACIÓN
// ==========================================================================
function initBajaRotacionModule() {
  const diasInput = document.getElementById("baja-rotacion-dias-input");
  const saveBtn = document.getElementById("btn-save-baja-rotacion-dias");
  const searchInput = document.getElementById("br-search-input");
  const catSelect = document.getElementById("br-filter-category");
  const whSelect = document.getElementById("br-filter-warehouse");
  const onlyStockCheck = document.getElementById("br-only-with-stock");
  if (!diasInput) return;

  const configuredDays = Math.max(1, parseInt(State.bajaRotacionDias, 10) || 30);
  diasInput.value = configuredDays;

  if (whSelect) {
    const prevWh = whSelect.value;
    whSelect.innerHTML = `<option value="">Todas las bodegas</option>` +
      (State.warehouses || []).map(w => `<option value="${w}">${w}</option>`).join("");
    if (prevWh && (State.warehouses || []).includes(prevWh)) {
      whSelect.value = prevWh;
    }
  }

  const syncPresetHighlight = (daysVal) => {
    document.querySelectorAll(".br-preset-btn").forEach(btn => {
      btn.classList.toggle("active", parseInt(btn.getAttribute("data-days"), 10) === daysVal);
    });
  };
  syncPresetHighlight(configuredDays);

  const modEl = document.getElementById("module-baja-rotacion");
  if (modEl && modEl.dataset.brBound !== "true") {
    modEl.dataset.brBound = "true";

    diasInput.addEventListener("input", () => {
      const val = Math.max(1, parseInt(diasInput.value, 10) || 1);
      syncPresetHighlight(val);
      renderBajaRotacionTable();
    });

    diasInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        if (saveBtn) saveBtn.click();
      }
    });

    document.querySelectorAll(".br-preset-btn").forEach(btn => {
      btn.addEventListener("click", () => {
        const d = parseInt(btn.getAttribute("data-days"), 10) || 30;
        diasInput.value = d;
        syncPresetHighlight(d);
        renderBajaRotacionTable();
      });
    });

    if (saveBtn) {
      saveBtn.addEventListener("click", () => {
        const newDays = Math.max(1, Math.min(3650, parseInt(diasInput.value, 10) || 30));
        diasInput.value = newDays;
        State.bajaRotacionDias = newDays;
        State.save(['bajaRotacionDias']);
        syncPresetHighlight(newDays);
        renderBajaRotacionTable();
        showCustomAlert(`✅ Tiempo de Baja Rotación establecido en ${newDays} días en el sistema.`, "success");
      });
    }

    if (searchInput) {
      searchInput.addEventListener("input", renderBajaRotacionTable);
      searchInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          renderBajaRotacionTable();
        }
      });
    }
    if (catSelect) catSelect.addEventListener("change", renderBajaRotacionTable);
    if (whSelect) whSelect.addEventListener("change", renderBajaRotacionTable);
    if (onlyStockCheck) onlyStockCheck.addEventListener("change", renderBajaRotacionTable);
  }

  renderBajaRotacionTable();
}

function renderBajaRotacionTable() {
  const tbody = document.querySelector("#table-baja-rotacion tbody");
  if (!tbody) return;
  tbody.innerHTML = "";

  const diasInput = document.getElementById("baja-rotacion-dias-input");
  const thresholdDays = Math.max(1, parseInt(diasInput?.value || State.bajaRotacionDias, 10) || 30);
  const searchRaw = (document.getElementById("br-search-input")?.value || "").trim();
  const catFilter = document.getElementById("br-filter-category")?.value || "";
  const whFilter = document.getElementById("br-filter-warehouse")?.value || "";
  const onlyWithStock = Boolean(document.getElementById("br-only-with-stock")?.checked);

  const norm = str => str ? String(str).normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase() : "";
  const searchQ = norm(searchRaw);

  const stockData = getInventoryStock();

  // Pre-calcular última fecha de venta, total vendido y primer ingreso en O(S + I)
  const lastSaleBySku = Object.create(null);
  const totalSoldBySku = Object.create(null);
  const firstEntryBySku = Object.create(null);

  (State.salidas || []).forEach(doc => {
    if (!doc || !doc.items || !doc.date) return;
    if (whFilter && doc.warehouse !== whFilter) return;
    const dStr = String(doc.date).slice(0, 10);
    doc.items.forEach(it => {
      if (!it || !it.sku) return;
      totalSoldBySku[it.sku] = (totalSoldBySku[it.sku] || 0) + (Number(it.qty) || 0);
      if (!lastSaleBySku[it.sku] || dStr > lastSaleBySku[it.sku]) {
        lastSaleBySku[it.sku] = dStr;
      }
    });
  });

  (State.ingresos || []).forEach(doc => {
    if (!doc || !doc.items || !doc.date) return;
    if (whFilter && doc.warehouse !== whFilter) return;
    const dStr = String(doc.date).slice(0, 10);
    doc.items.forEach(it => {
      if (!it || !it.sku) return;
      if (!firstEntryBySku[it.sku] || dStr < firstEntryBySku[it.sku]) {
        firstEntryBySku[it.sku] = dStr;
      }
    });
  });

  const now = new Date();
  const todayMidnightMs = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const msPerDay = 1000 * 60 * 60 * 24;

  const parseYmdMs = (ymd) => {
    if (!ymd) return NaN;
    const parts = ymd.split("-");
    if (parts.length < 3) return NaN;
    return new Date(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10)).getTime();
  };

  const matchedRows = [];
  let totalUnitsInmovilizadas = 0;
  let neverSoldCount = 0;

  (State.products || []).forEach(p => {
    if (!p || !p.sku) return;
    if (catFilter && p.category !== catFilter) return;
    if (searchQ && !norm(p.name).includes(searchQ) && !norm(p.sku).includes(searchQ)) return;

    const skuStockObj = stockData[p.sku] || {};
    const stockQty = whFilter
      ? (skuStockObj[whFilter] || 0)
      : (State.warehouses || []).reduce((sum, w) => sum + (skuStockObj[w] || 0), 0);

    if (onlyWithStock && stockQty <= 0) return;

    const lastSaleDate = lastSaleBySku[p.sku] || null;
    const firstEntryDate = firstEntryBySku[p.sku] || null;
    const totalSold = totalSoldBySku[p.sku] || 0;

    let daysWithoutSale = null;
    let qualifies = false;

    if (lastSaleDate) {
      const saleMs = parseYmdMs(lastSaleDate);
      daysWithoutSale = isNaN(saleMs) ? 0 : Math.max(0, Math.floor((todayMidnightMs - saleMs) / msPerDay));
      qualifies = daysWithoutSale >= thresholdDays;
    } else if (firstEntryDate) {
      const entryMs = parseYmdMs(firstEntryDate);
      daysWithoutSale = isNaN(entryMs) ? thresholdDays : Math.max(0, Math.floor((todayMidnightMs - entryMs) / msPerDay));
      qualifies = daysWithoutSale >= thresholdDays;
    } else {
      // Producto creado sin ingresos ni ventas aún: califica si nunca se ha vendido
      daysWithoutSale = null;
      qualifies = true;
    }

    if (!qualifies) return;

    totalUnitsInmovilizadas += Math.max(0, stockQty);
    if (!lastSaleDate) neverSoldCount++;

    const whDist = whFilter
      ? `${whFilter}: <strong>${stockQty}</strong>`
      : ((State.warehouses || [])
          .filter(w => (skuStockObj[w] || 0) > 0)
          .map(w => `${w}: <strong>${skuStockObj[w]}</strong>`)
          .join(" | ") || '<span class="text-muted">Sin existencias</span>');

    matchedRows.push({
      product: p,
      stockQty,
      lastSaleDate,
      firstEntryDate,
      daysWithoutSale,
      totalSold,
      whDist,
      sortScore: lastSaleDate ? daysWithoutSale : (daysWithoutSale !== null ? 100000 + daysWithoutSale : 999999)
    });
  });

  // Ordenar: primero los que llevan más tiempo sin venderse / nunca vendidos
  matchedRows.sort((a, b) => b.sortScore - a.sortScore || b.stockQty - a.stockQty);

  const elTotalProds = document.getElementById("br-kpi-total-prods");
  const elTotalUnits = document.getElementById("br-kpi-total-units");
  const elNeverSold = document.getElementById("br-kpi-never-sold");
  const elThreshold = document.getElementById("br-kpi-threshold-label");
  const elBadge = document.getElementById("br-results-badge");

  if (elTotalProds) elTotalProds.textContent = matchedRows.length.toLocaleString("es-CO");
  if (elTotalUnits) elTotalUnits.textContent = totalUnitsInmovilizadas.toLocaleString("es-CO");
  if (elNeverSold) elNeverSold.textContent = neverSoldCount.toLocaleString("es-CO");
  if (elThreshold) elThreshold.textContent = `${State.bajaRotacionDias || 30} días`;
  if (elBadge) elBadge.textContent = `${matchedRows.length} producto${matchedRows.length === 1 ? "" : "s"} (>= ${thresholdDays} días)`;

  if (matchedRows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="8" class="text-center text-muted" style="padding: 24px;">No hay productos que superen los ${thresholdDays} días sin ventas con los filtros seleccionados.</td></tr>`;
    return;
  }

  const frag = document.createDocumentFragment();
  matchedRows.forEach(row => {
    const p = row.product;
    const photoHtml = hasRenderablePhoto(p.photo)
      ? `<img src="${p.photo}" loading="lazy" decoding="async" style="width: 38px; height: 38px; object-fit: cover; border-radius: 6px;" alt="${p.name}">`
      : `<span class="text-muted font-sm">—</span>`;

    const lastSaleHtml = row.lastSaleDate
      ? `<span class="text-bold">${row.lastSaleDate}</span>`
      : (row.firstEntryDate
          ? `<span class="badge badge-danger">Sin ventas</span><br><small class="text-muted">Ingreso: ${row.firstEntryDate}</small>`
          : `<span class="badge badge-danger">Sin ventas</span>`);

    let daysBadgeClass = "badge-warning";
    let daysLabel = "";
    if (!row.lastSaleDate && row.daysWithoutSale === null) {
      daysBadgeClass = "badge-danger";
      daysLabel = "Nunca vendido";
    } else if (!row.lastSaleDate) {
      daysBadgeClass = "badge-danger";
      daysLabel = `${row.daysWithoutSale} días (sin ventas)`;
    } else if (row.daysWithoutSale >= thresholdDays * 2 || row.daysWithoutSale >= 90) {
      daysBadgeClass = "badge-danger";
      daysLabel = `${row.daysWithoutSale} días`;
    } else {
      daysBadgeClass = "badge-warning";
      daysLabel = `${row.daysWithoutSale} días`;
    }

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${photoHtml}</td>
      <td>
        <span class="text-bold">${p.name}</span><br>
        <small class="text-muted">${p.sku}</small>
      </td>
      <td><span class="badge badge-teal">${p.category}</span></td>
      <td class="font-sm">${row.whDist}</td>
      <td class="text-center"><span class="badge ${row.stockQty > 0 ? 'badge-primary' : 'badge-secondary'} font-md">${row.stockQty.toLocaleString("es-CO")}</span></td>
      <td class="text-center">${lastSaleHtml}</td>
      <td class="text-center"><span class="badge ${daysBadgeClass}">${daysLabel}</span></td>
      <td class="text-center text-bold">${row.totalSold.toLocaleString("es-CO")} uds</td>
    `;
    frag.appendChild(tr);
  });

  tbody.appendChild(frag);
}

let _customProdPromptHandlers = { onConfirm: null, onCancel: null };
let _customProdPromptBound = false;

function openCustomProdPrompt(onConfirm, onCancel) {
  const modalCustomProd = document.getElementById("modal-custom-prod-prompt");
  const inputCustomQty = document.getElementById("input-custom-prod-qty");
  if (!modalCustomProd || !inputCustomQty) return;

  _customProdPromptHandlers = {
    onConfirm: typeof onConfirm === "function" ? onConfirm : null,
    onCancel: typeof onCancel === "function" ? onCancel : null
  };

  if (!_customProdPromptBound) {
    _customProdPromptBound = true;

    const closePrompt = () => {
      modalCustomProd.classList.add("hidden");
      if (_customProdPromptHandlers.onCancel) _customProdPromptHandlers.onCancel();
    };

    const confirmPrompt = () => {
      const count = parseInt(inputCustomQty.value, 10) || 0;
      if (count < 1 || count > 100) {
        showCustomAlert("Ingrese una cantidad válida de productos a agregar (entre 1 y 100).", "warning");
        return;
      }
      modalCustomProd.classList.add("hidden");
      if (_customProdPromptHandlers.onConfirm) _customProdPromptHandlers.onConfirm(count);
    };

    document.getElementById("btn-confirm-custom-prod-prompt")?.addEventListener("click", confirmPrompt);
    document.getElementById("btn-cancel-custom-prod-prompt")?.addEventListener("click", closePrompt);
    document.getElementById("btn-close-custom-prod-prompt")?.addEventListener("click", closePrompt);
    inputCustomQty.addEventListener("keydown", (evt) => {
      if (evt.key === "Enter") {
        evt.preventDefault();
        confirmPrompt();
      } else if (evt.key === "Escape") {
        evt.preventDefault();
        closePrompt();
      }
    });
  }

  inputCustomQty.value = "1";
  modalCustomProd.classList.remove("hidden");
  refreshIconsIn(modalCustomProd);
  setTimeout(() => {
    inputCustomQty.focus();
    inputCustomQty.select();
  }, 40);
}

// ==========================================================================
// FLUJO OBLIGATORIO VENTAS -> VENTANA EMERGENTE FACTURA DE VENTA (ME / ACCESORIOS ME)
// ==========================================================================
let _pendingVentaFacturaDraft = null;
let _vfModalItems = [];
let _isProcessingVentaFactura = false;
let _currentVentaFacturaIdempotencyKey = null;
let _vfPreviewReqSeq = 0;

async function refreshVentaFacturaConsecutivoPreview() {
  const reqSeq = ++_vfPreviewReqSeq;
  try {
    const res = await fetch(`/api/facturacion/next-preview?docType=${encodeURIComponent("Factura De Venta")}`, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store"
    });
    if (!res.ok) return;
    const data = await res.json();
    if (reqSeq !== _vfPreviewReqSeq || _isProcessingVentaFactura || !data || !data.nextId) return;
    const el = document.getElementById("vf-consecutivo");
    if (el) el.textContent = data.nextId;
  } catch (e) {}
}

function resetVentaFacturaModalState() {
  _pendingVentaFacturaDraft = null;
  _vfModalItems = [];
  _currentVentaFacturaIdempotencyKey = null;

  const modal = document.getElementById("modal-venta-factura");
  if (modal) modal.classList.add("hidden");

  const vfForm = document.getElementById("form-venta-factura");
  if (vfForm) vfForm.reset();

  const ciudadSelect = document.getElementById("vf-ciudad");
  if (ciudadSelect) {
    ciudadSelect.innerHTML = `<option value="">Seleccione Ciudad...</option>`;
    ciudadSelect.disabled = true;
  }

  ["vf-toggle-garantia", "vf-toggle-fe", "vf-toggle-retencion", "vf-toggle-envio", "vf-toggle-custom-prod"].forEach(tid => {
    const el = document.getElementById(tid);
    if (el) el.checked = false;
  });

  const feWrap = document.getElementById("vf-fe-number-wrap");
  if (feWrap) feWrap.classList.add("hidden");
  const retWrap = document.getElementById("vf-retencion-wrap");
  if (retWrap) retWrap.classList.add("hidden");

  ["vf-fe-number", "vf-observaciones", "vf-nombre", "vf-nit", "vf-telefono", "vf-direccion", "vf-correo"].forEach(fid => {
    const el = document.getElementById(fid);
    if (el) el.value = "";
  });

  const tbody = document.querySelector("#table-vf-items tbody");
  if (tbody) tbody.innerHTML = "";
  ["vf-subtotal", "vf-descuento", "vf-total-pagar"].forEach(tid => {
    const el = document.getElementById(tid);
    if (el) el.textContent = "$ 0";
  });
}

function syncVentaFacturaSpecialSwitches() {
  const toggleEnvio = document.getElementById("vf-toggle-envio");
  const toggleCustom = document.getElementById("vf-toggle-custom-prod");
  if (toggleEnvio) {
    toggleEnvio.checked = _vfModalItems.some(it => it && it.rowType === "shipping");
  }
  if (toggleCustom) {
    toggleCustom.checked = _vfModalItems.some(it => it && it.rowType === "custom");
  }
}

function renderVentaFacturaModalItems() {
  const tbody = document.querySelector("#table-vf-items tbody");
  if (!tbody) return;
  tbody.innerHTML = "";

  _vfModalItems.forEach((it, idx) => {
    const rowType = it.rowType || "sale";
    const isShipping = rowType === "shipping";
    const isCustom = rowType === "custom";
    const lineTotal = (Number(it.qty) || 0) * ((Number(it.unitPrice) || 0) - (Number(it.discount) || 0));

    let qtyHtml = `<span style="font-weight: 700;">${it.qty}</span>`;
    if (isCustom) {
      qtyHtml = `<input type="number" min="1" class="form-control vf-item-qty" data-index="${idx}" value="${it.qty}" style="text-align: center; padding: 4px 6px;">`;
    }

    let descHtml = `
      <span style="font-weight: 600;">${it.desc}</span><br>
      <small class="text-muted">${it.sku || ""}</small>
    `;
    let categoryBadgeHtml = `<span class="badge badge-teal">${it.category || "ME"}</span>`;
    if (isShipping) {
      descHtml = `<input type="text" class="form-control" value="Envío" readonly style="font-weight: 600; background: var(--bg-primary);">`;
      categoryBadgeHtml = `<span class="badge badge-teal" style="background: rgba(15, 118, 110, 0.14); color: #0f766e;">Envío</span>`;
    } else if (isCustom) {
      const safeDesc = String(it.desc || "").replace(/"/g, "&quot;");
      descHtml = `<input type="text" class="form-control vf-item-desc-custom" data-index="${idx}" value="${safeDesc}" placeholder="Descripción del producto no creado..." autocomplete="off">`;
      categoryBadgeHtml = `<span class="badge badge-secondary" style="background: rgba(124, 58, 237, 0.14); color: #7c3aed;">No creado</span>`;
    }

    const actionHtml = (isShipping || isCustom)
      ? `<button type="button" class="btn btn-danger btn-sm btn-remove-vf-row" data-index="${idx}" title="Quitar fila" style="padding: 4px 8px;"><i data-lucide="trash-2" style="width: 14px; height: 14px;"></i></button>`
      : "";

    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td style="text-align: center; vertical-align: middle;">${qtyHtml}</td>
      <td style="vertical-align: middle;">${descHtml}</td>
      <td style="vertical-align: middle;">${categoryBadgeHtml}</td>
      <td style="vertical-align: middle;">
        <input type="text" class="form-control vf-item-price" data-index="${idx}" inputmode="numeric" autocomplete="off"
          value="${it.unitPrice ? Math.round(it.unitPrice).toLocaleString('es-CO') : ''}" placeholder="0">
      </td>
      <td style="vertical-align: middle;">
        <input type="text" class="form-control vf-item-dcto" data-index="${idx}" inputmode="numeric" autocomplete="off"
          value="${it.discount ? Math.round(it.discount).toLocaleString('es-CO') : ''}" placeholder="0">
      </td>
      <td style="vertical-align: middle; text-align: right; font-weight: 700;" id="vf-line-total-${idx}">
        $ ${Math.round(lineTotal).toLocaleString("es-CO")}
      </td>
      <td style="vertical-align: middle; text-align: center;">${actionHtml}</td>
    `;
    tbody.appendChild(tr);
  });

  const updateVfTotals = () => {
    let sub = 0;
    let dct = 0;
    _vfModalItems.forEach((it, idx) => {
      const qty = Number(it.qty) || 0;
      const unitPrice = Number(it.unitPrice) || 0;
      const discount = Number(it.discount) || 0;
      const lt = qty * (unitPrice - discount);
      sub += qty * unitPrice;
      dct += qty * discount;
      const cell = document.getElementById(`vf-line-total-${idx}`);
      if (cell) cell.textContent = `$ ${Math.round(lt).toLocaleString("es-CO")}`;
    });
    const tot = sub - dct;
    document.getElementById("vf-subtotal").textContent = `$ ${Math.round(sub).toLocaleString("es-CO")}`;
    document.getElementById("vf-descuento").textContent = `$ ${Math.round(dct).toLocaleString("es-CO")}`;
    document.getElementById("vf-total-pagar").textContent = `$ ${Math.round(tot).toLocaleString("es-CO")}`;
  };

  tbody.querySelectorAll(".vf-item-qty").forEach(inp => {
    inp.addEventListener("input", function() {
      const idx = parseInt(this.getAttribute("data-index"), 10);
      const val = Math.max(1, parseInt(this.value, 10) || 1);
      _vfModalItems[idx].qty = val;
      updateVfTotals();
    });
  });

  tbody.querySelectorAll(".vf-item-desc-custom").forEach(inp => {
    inp.addEventListener("input", function() {
      const idx = parseInt(this.getAttribute("data-index"), 10);
      _vfModalItems[idx].desc = this.value;
    });
  });

  tbody.querySelectorAll(".vf-item-price").forEach(inp => {
    inp.addEventListener("input", function() {
      formatFacturacionNumInput(this);
      const idx = parseInt(this.getAttribute("data-index"), 10);
      _vfModalItems[idx].unitPrice = getUnformattedFacturacionNum(this.value);
      updateVfTotals();
    });
  });

  tbody.querySelectorAll(".vf-item-dcto").forEach(inp => {
    inp.addEventListener("input", function() {
      formatFacturacionNumInput(this);
      const idx = parseInt(this.getAttribute("data-index"), 10);
      _vfModalItems[idx].discount = getUnformattedFacturacionNum(this.value);
      updateVfTotals();
    });
  });

  tbody.querySelectorAll(".btn-remove-vf-row").forEach(btn => {
    btn.addEventListener("click", function() {
      const idx = parseInt(this.getAttribute("data-index"), 10);
      if (idx >= 0 && idx < _vfModalItems.length) {
        _vfModalItems.splice(idx, 1);
        syncVentaFacturaSpecialSwitches();
        renderVentaFacturaModalItems();
      }
    });
  });

  refreshIconsIn(tbody);
  syncVentaFacturaSpecialSwitches();
  updateVfTotals();
}

function initVentaFacturaModalBindings() {
  const modal = document.getElementById("modal-venta-factura");
  if (!modal || modal.dataset.vfBound === "true") return;
  modal.dataset.vfBound = "true";

  const deptoSelect = document.getElementById("vf-departamento");
  const ciudadSelect = document.getElementById("vf-ciudad");
  const nitInput = document.getElementById("vf-nit");
  const telInput = document.getElementById("vf-telefono");
  const toggleGarantia = document.getElementById("vf-toggle-garantia");
  const toggleFE = document.getElementById("vf-toggle-fe");
  const toggleRet = document.getElementById("vf-toggle-retencion");
  const feWrap = document.getElementById("vf-fe-number-wrap");
  const feNumInput = document.getElementById("vf-fe-number");
  const retWrap = document.getElementById("vf-retencion-wrap");
  const obsInput = document.getElementById("vf-observaciones");

  const FE_PREFIX = "Aplica para Factura Electrónica:";
  const feLineRegex = /Aplica para Factura Electrónica:\s*(.*)/i;
  const RET_TEXT = "Cliente Exige Retención: SÍ";

  if (deptoSelect && typeof COLOMBIA_GEODATA !== "undefined") {
    deptoSelect.innerHTML = `<option value="">Seleccione Depto...</option>` +
      Object.keys(COLOMBIA_GEODATA).sort().map(d => `<option value="${d}">${d}</option>`).join("");

    deptoSelect.addEventListener("change", function() {
      if (this.value && COLOMBIA_GEODATA[this.value]) {
        ciudadSelect.innerHTML = `<option value="">Seleccione Ciudad...</option>` +
          [...COLOMBIA_GEODATA[this.value]].sort().map(c => `<option value="${c}">${c}</option>`).join("");
        ciudadSelect.disabled = false;
      } else {
        ciudadSelect.innerHTML = `<option value="">Seleccione Ciudad...</option>`;
        ciudadSelect.disabled = true;
      }
    });
  }

  if (nitInput) {
    nitInput.addEventListener("input", function() {
      formatFacturacionNumInput(this);
    });
  }

  if (telInput) {
    telInput.addEventListener("input", function() {
      this.value = this.value.replace(/\D/g, "").slice(0, 12);
    });
  }

  const syncFeLineInObs = () => {
    if (!obsInput) return;
    let cur = obsInput.value;
    if (toggleFE && toggleFE.checked) {
      const numTxt = (feNumInput?.value || "").trim() || "PENDIENTE";
      const feLine = `${FE_PREFIX} ${numTxt}`;
      if (feLineRegex.test(cur)) {
        cur = cur.replace(feLineRegex, feLine);
      } else {
        cur = cur.trim() ? `${cur.trim()}\n${feLine}` : feLine;
      }
    } else {
      cur = cur.replace(feLineRegex, "").replace(/\n\s*\n/g, "\n").trim();
    }
    obsInput.value = cur;
  };

  if (toggleGarantia && obsInput) {
    toggleGarantia.addEventListener("change", function() {
      let cur = obsInput.value;
      if (this.checked) {
        if (!cur.includes(GARANTIA_NOTA_TEXT)) {
          obsInput.value = cur.trim() ? `${cur.trim()}\n\n${GARANTIA_NOTA_TEXT}` : GARANTIA_NOTA_TEXT;
        }
      } else {
        obsInput.value = cur.replace(GARANTIA_NOTA_TEXT, "").trim();
      }
    });
  }

  if (toggleFE) {
    toggleFE.addEventListener("change", function() {
      if (feWrap) feWrap.classList.toggle("hidden", !this.checked);
      if (retWrap) retWrap.classList.toggle("hidden", !this.checked);
      if (!this.checked && toggleRet) {
        toggleRet.checked = false;
        if (obsInput && obsInput.value.includes(RET_TEXT)) {
          obsInput.value = obsInput.value.replace(RET_TEXT, "").trim();
        }
      }
      syncFeLineInObs();
    });
  }

  if (feNumInput) {
    feNumInput.addEventListener("input", syncFeLineInObs);
  }

  if (toggleRet && obsInput) {
    toggleRet.addEventListener("change", function() {
      let cur = obsInput.value;
      if (this.checked) {
        if (!cur.includes(RET_TEXT)) {
          obsInput.value = cur.trim() ? `${cur.trim()}\n${RET_TEXT}` : RET_TEXT;
        }
      } else {
        obsInput.value = cur.replace(RET_TEXT, "").trim();
      }
    });
  }

  const cancelAndReturnToVentas = () => {
    if (_isProcessingVentaFactura) return;
    resetVentaFacturaModalState();
    showCustomAlert("⚠️ La salida no fue procesada. Recuerde que no se puede realizar una venta de ME o Accesorios ME sin emitir su Factura de Venta.", "warning");
  };

  // --- SWITCHES: AGREGAR ENVÍO Y PRODUCTO NO CREADO EN VENTANA EMERGENTE DE VENTAS ---
  const toggleVfEnvio = document.getElementById("vf-toggle-envio");
  if (toggleVfEnvio) {
    toggleVfEnvio.addEventListener("change", function() {
      if (this.checked) {
        if (!_vfModalItems.some(it => it && it.rowType === "shipping")) {
          _vfModalItems.push({
            rowType: "shipping",
            qty: 1,
            desc: "Envío",
            unitPrice: 0,
            discount: 0
          });
          renderVentaFacturaModalItems();
          setTimeout(() => {
            const shipIdx = _vfModalItems.findIndex(it => it && it.rowType === "shipping");
            if (shipIdx > -1) {
              document.querySelector(`#table-vf-items .vf-item-price[data-index="${shipIdx}"]`)?.focus();
            }
          }, 30);
        }
      } else {
        _vfModalItems = _vfModalItems.filter(it => !it || it.rowType !== "shipping");
        renderVentaFacturaModalItems();
      }
    });
  }

  const toggleVfCustomProd = document.getElementById("vf-toggle-custom-prod");
  const openVfCustomProdModal = () => {
    openCustomProdPrompt(
      (count) => {
        const firstNewIdx = _vfModalItems.length;
        for (let k = 0; k < count; k++) {
          _vfModalItems.push({
            rowType: "custom",
            qty: 1,
            desc: "",
            unitPrice: 0,
            discount: 0
          });
        }
        renderVentaFacturaModalItems();
        setTimeout(() => {
          document.querySelector(`#table-vf-items .vf-item-desc-custom[data-index="${firstNewIdx}"]`)?.focus();
        }, 40);
      },
      () => syncVentaFacturaSpecialSwitches()
    );
  };

  if (toggleVfCustomProd) {
    toggleVfCustomProd.addEventListener("change", async function() {
      if (this.checked) {
        openVfCustomProdModal();
      } else {
        const customRows = _vfModalItems.filter(it => it && it.rowType === "custom");
        const hasTypedData = customRows.some(it => (it.desc && it.desc.trim() !== "") || it.unitPrice > 0);
        if (hasTypedData) {
          const ok = await showCustomConfirm("¿Desea retirar todas las filas de 'Producto no creado' de la factura?");
          if (!ok) {
            syncVentaFacturaSpecialSwitches();
            return;
          }
        }
        _vfModalItems = _vfModalItems.filter(it => !it || it.rowType !== "custom");
        renderVentaFacturaModalItems();
      }
    });

    const vfCustomSpan = toggleVfCustomProd.closest("div")?.querySelector("span");
    if (vfCustomSpan) {
      vfCustomSpan.style.cursor = "pointer";
      vfCustomSpan.title = "Clic para agregar filas de producto no creado";
      vfCustomSpan.addEventListener("click", () => {
        openVfCustomProdModal();
      });
    }
  }

  document.getElementById("btn-close-venta-factura")?.addEventListener("click", cancelAndReturnToVentas);
  document.getElementById("btn-cancel-venta-factura")?.addEventListener("click", cancelAndReturnToVentas);

  document.getElementById("form-venta-factura")?.addEventListener("submit", async function(e) {
    e.preventDefault();
    if (_isProcessingVentaFactura || !_pendingVentaFacturaDraft) return;

    const fecha = document.getElementById("vf-fecha").value;
    const nombre = document.getElementById("vf-nombre").value.trim().toUpperCase();
    const nit = document.getElementById("vf-nit").value.trim().toUpperCase();
    const telefono = document.getElementById("vf-telefono").value.trim();
    const departamento = document.getElementById("vf-departamento").value;
    const ciudad = document.getElementById("vf-ciudad").value;
    const direccion = document.getElementById("vf-direccion").value.trim().toUpperCase();
    const correo = document.getElementById("vf-correo").value.trim().toUpperCase();
    const observaciones = document.getElementById("vf-observaciones").value.trim().toUpperCase();

    if (!fecha || !nombre || !nit || !telefono || !departamento || !ciudad || !direccion) {
      showCustomAlert("Complete todos los campos obligatorios (*) de la Factura de Venta (incluyendo Departamento, Ciudad y Dirección).", "warning");
      return;
    }

    const invalidCustomIdx = _vfModalItems.findIndex(it => it && it.rowType === "custom" && (!String(it.desc || "").trim() || (Number(it.qty) || 0) < 1));
    if (invalidCustomIdx !== -1) {
      showCustomAlert("Complete la descripción y cantidad válida de cada 'Producto no creado' antes de generar la factura.", "warning");
      document.querySelector(`#table-vf-items .vf-item-desc-custom[data-index="${invalidCustomIdx}"]`)?.focus();
      return;
    }

    const invalidDctoRow = _vfModalItems.find(it => it && (Number(it.discount) || 0) > (Number(it.unitPrice) || 0));
    if (invalidDctoRow) {
      showCustomAlert(`El valor de descuento no puede superar el valor unitario en "${invalidDctoRow.desc}".`, "warning");
      return;
    }

    const submitBtn = document.getElementById("btn-submit-venta-factura");
    const cancelBtn = document.getElementById("btn-cancel-venta-factura");
    const closeBtn = document.getElementById("btn-close-venta-factura");

    _isProcessingVentaFactura = true;
    _activeTransactionalWrites++;
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.setAttribute("aria-busy", "true");
      submitBtn.innerHTML = `<svg class="spin" xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg> Emitiendo Factura y Venta...`;
    }
    if (cancelBtn) cancelBtn.disabled = true;
    if (closeBtn) closeBtn.disabled = true;

    try {
      const draft = _pendingVentaFacturaDraft;
      const clonedDraftItems = (draft.items || []).map(it => ({
        ...it,
        serials: Array.isArray(it.serials) ? [...it.serials] : []
      }));

      let totalFactura = 0;
      const facturaItems = _vfModalItems.map((it) => {
        const qty = Math.max(1, Number(it.qty) || 1);
        const unitPrice = Number(it.unitPrice) || 0;
        const discount = Number(it.discount) || 0;
        const rowType = it.rowType || "sale";
        totalFactura += qty * (unitPrice - discount);
        if (rowType === "sale" && typeof it.saleIndex === "number" && clonedDraftItems[it.saleIndex]) {
          clonedDraftItems[it.saleIndex].price = Math.max(0, unitPrice - discount);
        }
        const itemEntry = {
          rowType: rowType === "sale" ? "catalog" : rowType,
          qty: qty,
          desc: rowType === "shipping" ? "Envío" : String(it.desc || "").trim().toUpperCase(),
          unitPrice: unitPrice,
          discount: discount
        };
        if (rowType !== "shipping" && it.sku) {
          itemEntry.sku = String(it.sku).trim();
        }
        if (rowType !== "shipping" && Array.isArray(it.serials) && it.serials.length > 0) {
          itemEntry.serials = it.serials.map(s => String(s || "").trim()).filter(Boolean);
        }
        return itemEntry;
      });

      const updatedClientSummary = `Nombre: ${nombre} | Cédula: ${nit} | Contacto: ${telefono}`;

      const salidaPayload = {
        date: fecha,
        warehouse: draft.warehouse,
        pve: draft.pve,
        items: clonedDraftItems,
        client: updatedClientSummary,
        carrier: draft.carrier,
        carrierGuide: draft.carrierGuide,
        carrierGuideName: draft.carrierGuideName || "",
        shippingCost: draft.shippingCost,
        seller: draft.seller,
        channel: draft.channel,
        mastershop: draft.mastershop,
        facturaElectronica: toggleFE && toggleFE.checked ? "Si" : draft.facturaElectronica,
        ean: draft.ean,
        notes: draft.notes,
        ventaNum: draft.ventaNum
      };

      const facturaPayload = {
        date: fecha,
        docType: "Factura De Venta",
        client: nombre,
        nit: nit,
        direccion: direccion,
        telefono: telefono,
        departamento: departamento,
        ciudad: ciudad,
        correo: correo,
        observaciones: observaciones,
        items: facturaItems,
        total: totalFactura
      };

      if (!_currentVentaFacturaIdempotencyKey) {
        _currentVentaFacturaIdempotencyKey = generateIdempotencyKey();
      }

      const res = await fetch("/api/salidas/create-atomic", {
        method: "POST",
        credentials: "same-origin",
        headers: {
          "Content-Type": "application/json",
          "X-Idempotency-Key": _currentVentaFacturaIdempotencyKey
        },
        body: JSON.stringify({
          idempotency_key: _currentVentaFacturaIdempotencyKey,
          salida: salidaPayload,
          factura: facturaPayload
        })
      });

      const resData = await res.json().catch(() => ({}));
      if (!res.ok) {
        if (res.status === 409) {
          _currentVentaFacturaIdempotencyKey = generateIdempotencyKey();
          await fetchInitialState(false);
          refreshVentaFacturaConsecutivoPreview();
        }
        showCustomAlert(resData.error || "No fue posible procesar la salida y factura en base de datos.", "error");
        return;
      }

      const persistedSalida = resData.salida;
      const persistedFactura = resData.factura;
      const salId = persistedSalida.id;
      const facId = persistedFactura.id;

      const vfConsecEl = document.getElementById("vf-consecutivo");
      if (vfConsecEl) vfConsecEl.textContent = facId;

      const liveSalida = { ...persistedSalida };
      if (liveSalida.carrierGuide === "__LAZY_IMAGE__" && draft.carrierGuide) {
        liveSalida.carrierGuide = draft.carrierGuide;
      }

      upsertStateRecord("salidas", liveSalida, "id", persistedSalida);
      upsertStateRecord("facturacion", persistedFactura, "id");
      updateSummaryWidget();

      const pdfFilename = `Factura De Venta_${facId}_${persistedFactura.client || nombre}.pdf`;
      let pdfOk = true;
      try {
        await exportFacturaVectorPDF(persistedFactura, pdfFilename);
      } catch (pdfErr) {
        pdfOk = false;
        console.error("Error exportando PDF de factura ME:", pdfErr);
      }

      resetVentaFacturaModalState();
      resetStockExitForm();

      if (pdfOk) {
        showCustomAlert(`✅ Salida ${salId} y Factura de Venta ${facId} generadas y exportadas en PDF con éxito.`, "success");
      } else {
        showCustomAlert(`⚠️ Salida ${salId} y Factura de Venta ${facId} guardadas correctamente, pero ocurrió un error al descargar el PDF. Puede exportarlo desde Documentos Creados.`, "warning");
      }
    } catch (err) {
      console.error("Error de red al procesar salida y factura ME:", err);
      showCustomAlert("Error de conexión con el servidor. Puede volver a presionar el botón de forma segura sin riesgo de duplicar la venta ni la factura.", "error");
    } finally {
      _activeTransactionalWrites = Math.max(0, _activeTransactionalWrites - 1);
      _isProcessingVentaFactura = false;
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.removeAttribute("aria-busy");
        submitBtn.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg> Generar y Exportar Factura PDF`;
      }
      if (cancelBtn) cancelBtn.disabled = false;
      if (closeBtn) closeBtn.disabled = false;
    }
  });
}

function openVentaFacturaModal(draft) {
  initVentaFacturaModalBindings();
  _pendingVentaFacturaDraft = draft;
  _currentVentaFacturaIdempotencyKey = generateIdempotencyKey();

  const modal = document.getElementById("modal-venta-factura");
  if (!modal) return;

  const consec = getNextFacturaConsecutivo("Factura De Venta");
  document.getElementById("vf-consecutivo").textContent = consec;
  refreshVentaFacturaConsecutivoPreview();
  document.getElementById("vf-fecha").value = draft.date || getLocalTodayYMD();
  document.getElementById("vf-nombre").value = draft.clNombre || "";

  const nitInput = document.getElementById("vf-nit");
  nitInput.value = (draft.clCedula || "").replace(/\D/g, "");
  formatFacturacionNumInput(nitInput);

  document.getElementById("vf-telefono").value = (draft.clContacto || "").replace(/\D/g, "").slice(0, 12);
  document.getElementById("vf-departamento").value = "";
  const ciudadSelect = document.getElementById("vf-ciudad");
  ciudadSelect.innerHTML = `<option value="">Seleccione Ciudad...</option>`;
  ciudadSelect.disabled = true;
  document.getElementById("vf-direccion").value = "";
  document.getElementById("vf-correo").value = "";

  // Preparar toggles y observaciones iniciales
  const toggleGarantia = document.getElementById("vf-toggle-garantia");
  const toggleFE = document.getElementById("vf-toggle-fe");
  const toggleRet = document.getElementById("vf-toggle-retencion");
  const feWrap = document.getElementById("vf-fe-number-wrap");
  const feNumInput = document.getElementById("vf-fe-number");
  const retWrap = document.getElementById("vf-retencion-wrap");
  const obsInput = document.getElementById("vf-observaciones");

  if (toggleGarantia) toggleGarantia.checked = false;
  if (toggleRet) toggleRet.checked = false;
  if (feNumInput) feNumInput.value = "";

  const initialNotes = [];
  if (draft.ean) initialNotes.push(`SERIALES / EAN: ${draft.ean}`);
  if (draft.notes) initialNotes.push(draft.notes);
  if (obsInput) obsInput.value = initialNotes.join("\n");

  const wantsFE = draft.facturaElectronica === "Si";
  if (toggleFE) {
    toggleFE.checked = wantsFE;
    if (feWrap) feWrap.classList.toggle("hidden", !wantsFE);
    if (retWrap) retWrap.classList.toggle("hidden", !wantsFE);
    if (wantsFE) toggleFE.dispatchEvent(new Event("change"));
  }

  _vfModalItems = (draft.items || []).map((it, idx) => ({
    rowType: "sale",
    saleIndex: idx,
    sku: it.sku,
    category: it.category,
    qty: Number(it.qty) || 1,
    desc: it.name || it.sku,
    unitPrice: Number(it.price) || 0,
    discount: 0,
    serials: Array.isArray(it.serials) ? [...it.serials] : []
  }));
  renderVentaFacturaModalItems();

  modal.classList.remove("hidden");
  refreshIconsIn(modal);
  setTimeout(() => {
    document.getElementById("vf-departamento")?.focus();
  }, 50);
}
