// Abrir un pedido en la pestaña Avance desde otra parte de la app (la campana de notificaciones,
// 23 dic 2026). El pedido queda anotado en sessionStorage y además se avisa con un evento:
//   · si Pedidos ya está abierto, el evento lo selecciona al instante;
//   · si no, Pedidos lo toma de sessionStorage en cuanto carga su lista.
// Así no hace falta pasar props por App.jsx.

const CLAVE = "abrir_pedido_avance";
export const EVENTO_ABRIR_PEDIDO = "abrir-pedido-avance";

export function pedirAvanceDePedido(codigo) {
  sessionStorage.setItem(CLAVE, codigo);
  window.dispatchEvent(new CustomEvent(EVENTO_ABRIR_PEDIDO, { detail: codigo }));
}

export function pedidoPendiente() {
  return sessionStorage.getItem(CLAVE);
}

export function olvidarPedidoPendiente() {
  sessionStorage.removeItem(CLAVE);
}
