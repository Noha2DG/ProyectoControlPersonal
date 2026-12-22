import { createContext, useContext, useState, useEffect } from "react";

const AuthContext = createContext(null);

// Sesión vencida (22 dic 2026): con el token vencido la API responde 401, pero cada pantalla trataba la
// respuesta como datos y mostraba "0 de 0" y tablas vacías. No hay un helper de fetch común (cada
// pantalla llama a fetch con authHeader()), así que se intercepta window.fetch UNA vez aquí: ante un 401
// del middleware de sesión (requireAuth: "Token inválido o expirado") a una petición que llevó el token
// de ESTA sesión, se borra la sesión y App cae a LoginPage (el hash se conserva: al volver a entrar llega
// a la misma pantalla). No se toca:
//   - /api/auth/login: un 401 ahí es clave equivocada.
//   - los 401 de token de báscula o de impresión (otros tokens, otro mensaje).
//   - una petición que salió con un token que ya se reemplazó (renovación en curso).
export const AVISO_SESION_VENCIDA = "cp_sesion_vencida";
const MENSAJES_SESION = ["Token inválido o expirado", "No autorizado"];
let alVencerSesion = null;
function tokenEnviado(input, init) {
  try {
    const h = init?.headers ? new Headers(init.headers) : input instanceof Request ? input.headers : null;
    const a = h?.get("Authorization") ?? "";
    return a.startsWith("Bearer ") ? a.slice(7) : null;
  } catch { return null; }
}
if (typeof window !== "undefined" && !window.__cpFetchSesion) {
  window.__cpFetchSesion = true;
  const fetchOriginal = window.fetch.bind(window);
  window.fetch = async (input, init) => {
    const res = await fetchOriginal(input, init);
    if (res.status !== 401 || !alVencerSesion) return res;
    const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
    if (url.includes("/api/auth/login")) return res;
    const enviado = tokenEnviado(input, init);
    if (!enviado || enviado !== localStorage.getItem("cp_token")) return res;
    const cuerpo = await res.clone().json().catch(() => null);
    if (MENSAJES_SESION.includes(cuerpo?.error)) alVencerSesion();
    return res;
  };
}

// Las mismas pantallas de kiosco que UsuariosPage (KIOSCO_KEYS): una cuenta que solo tiene estas es
// una pantalla de equipo (kiosco, báscula), no una persona.
const PANTALLAS_KIOSCO = ["kiosco", "kiosco_areas", "kiosco_destajo", "kiosco_ranking", "equipo", "pesaje_bascula"];
function soloPantallasKiosco(permisos) {
  if (!permisos) return false;
  const activos = Object.entries(permisos).filter(([, v]) => v && Object.values(v).some(Boolean)).map(([k]) => k);
  return activos.length > 0 && activos.every(k => PANTALLAS_KIOSCO.includes(k));
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    const token = localStorage.getItem("cp_token");
    const stored = localStorage.getItem("cp_user");
    if (token && stored) {
      setUser(JSON.parse(stored));
    }
    setLoading(false);
  }, []);

  const login = async (username, password) => {
    const res = await fetch("/api/auth/login", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username, password }),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "Error al iniciar sesión");
    localStorage.setItem("cp_token", data.token);
    localStorage.setItem("cp_user", JSON.stringify(data.user));
    setUser(data.user);
    return data.user;
  };

  const logout = () => {
    localStorage.removeItem("cp_token");
    localStorage.removeItem("cp_user");
    setUser(null);
  };

  useEffect(() => {
    alVencerSesion = () => {
      sessionStorage.setItem(AVISO_SESION_VENCIDA, "1");
      logout();
    };
    return () => { alVencerSesion = null; };
  }, []);

  // Reemite el token con el rol/permisos actuales de la BD — necesario tras editar la
  // propia cuenta, porque rol/permisos viajan embebidos en el JWT de la sesión activa.
  const refreshUser = async () => {
    const token = localStorage.getItem("cp_token");
    if (!token) return;
    const res = await fetch("/api/auth/refresh", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    if (!res.ok) return;
    const data = await res.json();
    localStorage.setItem("cp_token", data.token);
    localStorage.setItem("cp_user", JSON.stringify(data.user));
    setUser(data.user);
  };

  // Renovación silenciosa para las terminales de kiosco (Entrada/Salida, Transferencias, Uniformes,
  // Mi Producción y la pantalla de Ranking). Son dispositivos que quedan encendidos sin nadie que
  // los atienda.
  //
  // Ya NO es lo que los mantiene vivos: desde sep 2026 el token de kiosco se emite sin vencimiento
  // (ver firmarToken en backend/src/routes/auth.ts), justamente porque esta renovación solo protege
  // mientras el equipo siga encendido y con red — una PC apagada un mes largo llegaba igual al login.
  //
  // Sigue aquí por dos razones que no cubre el token eterno: (1) rol y permisos viajan DENTRO del
  // JWT, así que sin renovar, un cambio de permisos no llega nunca a una pantalla que jamás vuelve a
  // iniciar sesión; (2) migra sola a los equipos que todavía cargan un token viejo de 30 días —a la
  // primera renovación reciben uno sin vencimiento—, sin que nadie tenga que ir a re-loguearlos.
  //
  // Se renueva a los 60 s de arrancar (no de inmediato: si la pantalla se abrió justo al reiniciar
  // el equipo, la red puede no estar lista) y de ahí en adelante cada 12 h. Si falla, se reintenta
  // en la siguiente vuelta: con el token ya sin vencimiento, fallar no rompe nada.
  // También renueva una cuenta que en su sesión guardada todavía no dice "kiosco" pero solo tiene
  // pantallas de kiosco (p. ej. balanza01, 23 nov 2026): si inició sesión antes de que la cuenta
  // quedara como kiosco, cargaba un token de 8 h que nunca se renovaba y la báscula se cerraba sola.
  // Al renovar, el servidor la firma con el rol de la base (kiosco → sin vencimiento).
  const esPantalla = user?.rol === "kiosco" || soloPantallasKiosco(user?.permisos);
  useEffect(() => {
    if (!esPantalla) return;
    const renovar = () => { refreshUser(); };
    const inicial = setTimeout(renovar, 60_000);
    const periodico = setInterval(renovar, 12 * 60 * 60 * 1000);
    return () => { clearTimeout(inicial); clearInterval(periodico); };
  }, [esPantalla]); // eslint-disable-line react-hooks/exhaustive-deps

  return (
    <AuthContext.Provider value={{ user, loading, login, logout, refreshUser }}>
      {children}
    </AuthContext.Provider>
  );
}

export const useAuth = () => useContext(AuthContext);

// Misma regla que tienePermiso() en el backend (middleware/auth.ts) — se repite aquí
// porque el frontend no puede llamar directo a esa función. Debe existir un mirror en
// ambos lados: el backend es quien realmente bloquea, esto solo oculta la UI para que
// un usuario "solo Ver" no vea botones que el servidor le va a rechazar igual.
export function usePuede(mod, accion) {
  const { user } = useAuth();
  if (!user) return false;
  if (user.rol === "admin" && !user.permisos) return true;
  return !!user.permisos?.[mod]?.[accion];
}

export function authHeader() {
  const token = localStorage.getItem("cp_token");
  return token ? { Authorization: `Bearer ${token}` } : {};
}
