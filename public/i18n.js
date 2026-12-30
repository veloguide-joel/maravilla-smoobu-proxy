// public/i18n.js -- ES3: the Spanish version of the booking pages (checkout, split stay, manage booking).
//
// The language comes from the guest's site: links from the Spanish pages carry ?lang=es (?lang=en from the English ones). It is kept
// in this browser (localStorage "mv.lang") so the page stays in the same language after the payment page and in Manage booking, and the
// ?lang= part is removed from the address before the page's own script reads it. On a Spanish page this file swaps each known English
// text for its Spanish version as it appears (also text the page writes later). Home names, codes and amounts are never changed; a text
// with no translation stays in English and is listed in window.__mvMissing. Loaded as a classic script in <head>, so it runs before the
// page's module (which reads window.MV_LANG for dates, US$ and the language sent with the guest's details).
(function () {
  "use strict";
  var KEY = "mv.lang";
  var lang = null;
  try {
    var q = new URLSearchParams(location.search);
    var p = q.get("lang");
    if (p === "es" || p === "en") {
      lang = p;
      try { localStorage.setItem(KEY, p); } catch (e) { /* storage refused: this page only */ }
      q.delete("lang");
      var s = q.toString();
      history.replaceState(history.state, "", location.pathname + (s ? "?" + s : "") + location.hash);
    }
  } catch (e) { /* old browser: English */ }
  if (!lang) { try { lang = localStorage.getItem(KEY) === "es" ? "es" : "en"; } catch (e) { lang = "en"; } }
  window.MV_LANG = lang;
  var ES = lang === "es";

  // EN | ES switch in the header: the same page in the other language (the booking in this tab is kept)
  document.addEventListener("DOMContentLoaded", function () {
    var head = document.querySelector("header.brand");
    if (!head || document.getElementById("mvLang")) return;
    var a = document.createElement("a");
    a.id = "mvLang"; a.className = "mv-lang"; a.setAttribute("translate", "no");
    a.textContent = ES ? "EN" : "ES"; a.setAttribute("lang", ES ? "en" : "es");
    a.setAttribute("aria-label", ES ? "View this page in English" : "Ver esta página en español");
    a.href = "#";
    a.addEventListener("click", function (ev) {
      ev.preventDefault();
      try { localStorage.setItem(KEY, ES ? "en" : "es"); } catch (e) { /* ignore */ }
      var q2 = new URLSearchParams(location.search); q2.set("lang", ES ? "en" : "es");
      location.replace(location.pathname + "?" + q2.toString() + location.hash);
    });
    head.appendChild(a);
  });
  if (!ES) return;
  document.documentElement.lang = "es";

  var C = "info@micasadirect.com";
  var D = {
    // header, banner, page titles
    "Secure checkout": "Pago seguro", "Manage my booking": "Mi reserva", "Stays": "Estancias", "Bucerías guide": "Guía de Bucerías",
    "Manage booking": "Mi reserva", "Contact": "Contacto", "MiCasaDirect home": "Inicio de MiCasaDirect",
    "Test environment.": "Entorno de prueba.", "No real booking is made and no real card is charged.": "No se hace ninguna reserva real ni se cobra ninguna tarjeta real.",
    "MiCasaDirect — Secure checkout": "MiCasaDirect: pago seguro", "MiCasaDirect — Manage my booking": "MiCasaDirect: mi reserva",
    "MiCasaDirect — Book both homes": "MiCasaDirect: reserva ambas casas",
    // summary card
    "Your stay": "Tu estancia", "Dates": "Fechas", "Guests": "Huéspedes", "Price details": "Detalle del precio",
    "Questions before you book? We live in Bucerías and answer quickly:": "¿Preguntas antes de reservar? Vivimos en Bucerías y respondemos rápido:",
    "WhatsApp us": "escríbenos por WhatsApp", "or": "o", "email info@micasadirect.com": "al correo info@micasadirect.com",
    // screens (guestCopy)
    "One moment…": "Un momento…",
    "Check the details below, then continue to see the total price.": "Revisa los datos abajo y continúa para ver el precio total.",
    "Your details": "Tus datos",
    "Check your stay and total, then enter your details. Nothing is charged at this step.": "Revisa tu estancia y el total, y luego escribe tus datos. En este paso no se cobra nada.",
    "Ready for payment": "Listo para pagar",
    "Continue to our secure payment page (Stripe) to pay by card.": "Continúa a nuestra página de pago segura (Stripe) para pagar con tarjeta.",
    "Opening the secure payment page…": "Abriendo la página de pago segura…",
    "Checking your payment": "Revisando tu pago",
    "You are back from the payment page. We are confirming the result with our system. Please do not pay again. This page updates by itself.": "Regresaste de la página de pago. Estamos confirmando el resultado con nuestro sistema. Por favor no vuelvas a pagar. Esta página se actualiza sola.",
    "Your Bucerías stay is almost ready": "Tu estancia en Bucerías está casi lista",
    "Payment approved. We are reserving your dates and making a final check. This usually takes less than a minute. Please do not pay again. This page updates by itself, and we email you as soon as it is confirmed.": "Pago aprobado. Estamos reservando tus fechas y haciendo una última revisión. Normalmente tarda menos de un minuto. Por favor no vuelvas a pagar. Esta página se actualiza sola y te enviamos un correo en cuanto quede confirmada.",
    "Almost there — finishing your booking": "Ya casi: estamos terminando tu reserva",
    "Your payment was received and your dates are reserved. We are finishing the booking now. Please do not pay again. This page updates by itself.": "Recibimos tu pago y tus fechas están reservadas. Estamos terminando la reserva. Por favor no vuelvas a pagar. Esta página se actualiza sola.",
    "You're going to Bucerías!": "¡Te vas a Bucerías!",
    "This booking was not completed": "Esta reserva no se completó",
    "This booking request is closed. If a payment was not completed, you were not charged. You can start again from the property page.": "Esta solicitud de reserva está cerrada. Si no se completó un pago, no se te cobró nada. Puedes empezar de nuevo desde la página de la propiedad.",
    "We need to check this booking": "Necesitamos revisar esta reserva",
    "This page can no longer check this booking": "Esta página ya no puede revisar esta reserva",
    "Status not confirmed": "Estado sin confirmar",
    "We could not read the current status. Please wait a moment, then check again below.": "No pudimos leer el estado actual. Espera un momento y vuelve a revisar abajo.",
    "Please check again below.": "Vuelve a revisar abajo.",
    "We could not confirm your request": "No pudimos confirmar tu solicitud",
    "Your request may or may not have reached us. Before starting again, wait a moment so that two requests are not made.": "Es posible que tu solicitud nos haya llegado o no. Antes de empezar de nuevo, espera un momento para no hacer dos solicitudes.",
    "Choose your stay first": "Primero elige tu estancia",
    "This booking link is not complete. Please go back to the property page and choose your dates again.": "Este enlace de reserva está incompleto. Regresa a la página de la propiedad y vuelve a elegir tus fechas.",
    "Please choose a property and dates on our site, then use Book now.": "Elige una propiedad y fechas en nuestro sitio y luego presiona Reservar.",
    // split stay (checkout page)
    "Step 2 of 2": "Paso 2 de 2", "Now pay for": "Ahora paga",
    "Your first home's payment is approved. Your second home is held for you, with your details already filled in.": "El pago de tu primera casa está aprobado. Tu segunda casa está apartada para ti, con tus datos ya escritos.",
    "Pay for my second home": "Pagar mi segunda casa", "Book my second home again": "Reservar de nuevo mi segunda casa",
    "These are two separate bookings. If you don't complete the second booking, your first booking still stands under its own terms.": "Son dos reservas separadas. Si no completas la segunda reserva, tu primera reserva sigue vigente con sus propias condiciones.",
    "Both homes are booked. You'll receive a confirmation email for each one.": "Ambas casas están reservadas. Recibirás un correo de confirmación por cada una.",
    "The hold on your second home has run out, so it needs to be booked again. Your first booking is not affected.": "El apartado de tu segunda casa venció, así que hay que reservarla de nuevo. Tu primera reserva no se ve afectada.",
    "your second home": "tu segunda casa",
    // COMBO1: stay together (two or three homes on the same dates)
    "Step 2 of 3": "Paso 2 de 3", "Step 3 of 3": "Paso 3 de 3", "your third home": "tu tercera casa",
    "Your second home's payment is approved. Your third home is held for you, with your details already filled in.": "El pago de tu segunda casa está aprobado. Tu tercera casa está apartada para ti, con tus datos ya escritos.",
    "Pay for my third home": "Pagar mi tercera casa",
    "We couldn't open the payment page for your second home just now. Please try again in a moment.": "No pudimos abrir la página de pago de tu segunda casa en este momento. Intenta de nuevo en un momento.",
    "All three homes are booked. You'll receive a confirmation email for each one.": "Las tres casas están reservadas. Recibirás un correo de confirmación por cada una.",
    "The hold on your third home has run out, so it needs to be booked again. Your other bookings are not affected.": "El apartado de tu tercera casa venció, así que hay que reservarla de nuevo. Tus otras reservas no se ven afectadas.",
    "We couldn't open the payment page for your third home just now. Please try again in a moment.": "No pudimos abrir la página de pago de tu tercera casa en este momento. Intenta de nuevo en un momento.",
    "Your three homes": "Tus tres casas", "Checking all three homes and their prices…": "Revisando las tres casas y sus precios…",
    "Book all three homes": "Reserva las tres casas", "One form for all three homes.": "Un solo formulario para las tres casas.", "MiCasaDirect — Book all three homes": "MiCasaDirect — Reserva las tres casas", "Holding all three homes for you.": "Apartando las tres casas para ti.",
    "Check all three homes and the total, then enter your details once. Nothing is charged at this step.": "Revisa las tres casas y el total, y luego escribe tus datos una sola vez. En este paso no se cobra nada.",
    "Three bookings, each with its own terms": "Tres reservas, cada una con sus propias condiciones", "Total for all three homes": "Total de las tres casas",
    "These are three separate bookings, each with its own price and terms. You pay for each home separately, one after the other. If you don't complete a later booking, the bookings you already paid for still stand under their own terms.": "Son tres reservas separadas, cada una con su propio precio y condiciones. Pagas cada casa por separado, una tras otra. Si no completas una de las siguientes reservas, las que ya pagaste siguen válidas con sus propias condiciones.",
    "Please tick the box to confirm you understand these are three separate bookings.": "Marca la casilla para confirmar que entiendes que son tres reservas separadas.",
    // forms and buttons
    "Book this new stay": "Reservar esta nueva estancia",
    "The booking shown above stays as it is. This only starts a new booking on this page.": "La reserva de arriba se queda como está. Esto solo empieza una reserva nueva en esta página.",
    "See the total price": "Ver el precio total", "Discount code (optional)": "Código de descuento (opcional)", "Apply": "Aplicar",
    "Contact details": "Datos de contacto", "First name": "Nombre", "Last name": "Apellido", "Email": "Correo electrónico", "Confirm email": "Confirma tu correo",
    "Your confirmation is sent to this address, so please check it carefully.": "Tu confirmación se envía a este correo, así que revísalo con cuidado.",
    "Your confirmations are sent to this address, so please check it carefully.": "Tus confirmaciones se envían a este correo, así que revísalo con cuidado.",
    "Phone (optional)": "Teléfono (opcional)", "How would you like to pay?": "¿Cómo quieres pagar?",
    "With the deposit, we save your card securely with Stripe and charge the balance automatically on that date. We email you a receipt.": "Con el depósito, guardamos tu tarjeta de forma segura con Stripe y cobramos el saldo automáticamente en esa fecha. Te enviamos un recibo por correo.",
    "Cancellation policy": "Política de cancelación", "Continue": "Continuar", "Continue to secure payment": "Continuar al pago seguro",
    "Payment is taken by card on Stripe's secure page. We never see your card number.": "El pago se hace con tarjeta en la página segura de Stripe. Nunca vemos el número de tu tarjeta.",
    "Prices are in US dollars (USD). On Stripe's secure page you can choose to pay in your card's own currency, such as Mexican pesos or Canadian dollars.": "Los precios están en dólares estadounidenses (USD). En la página segura de Stripe puedes elegir pagar en la moneda de tu tarjeta, como pesos mexicanos o dólares canadienses.",
    "Start a new booking request": "Empezar una nueva solicitud de reserva", "Send my details again": "Enviar mis datos de nuevo",
    "Booking is not available right now.": "La reserva no está disponible en este momento.", "Booking is not available right now": "La reserva no está disponible en este momento",
    "Your booking": "Tu reserva", "While you wait": "Mientras esperas",
    "View my booking": "Ver mi reserva", "Explore the Bucerías guide": "Explorar la guía de Bucerías", "Back to MiCasaDirect": "Volver a MiCasaDirect",
    "Refresh status": "Actualizar estado", "Leave this booking on this device…": "Dejar esta reserva en este dispositivo…",
    "Confirmed": "Confirmada", "Booking in progress": "Reserva en curso",
    "Payment approved": "Pago aprobado", "Dates reserved": "Fechas reservadas", "Final check": "Revisión final",
    "You can keep this page open or close it: we will email your confirmation either way.": "Puedes dejar esta página abierta o cerrarla: te enviaremos tu confirmación por correo de cualquier forma.",
    "This is taking longer than usual. Your booking is still being processed and we will email you. You can also check again below.": "Esto está tardando más de lo normal. Tu reserva sigue en proceso y te enviaremos un correo. También puedes volver a revisar abajo.",
    // cancellation policy (same meaning as the Spanish confirmation e-mail)
    "To cancel, email info@micasadirect.com with your booking reference.": "Para cancelar, escribe a info@micasadirect.com con tu referencia de reservación.",
    "90 days or more before arrival: we refund the amount you paid, including taxes, less a cancellation fee of US$250 plus 16% IVA (US$290 in total).": "90 días o más antes de la llegada: reembolsamos el monto pagado, incluidos los impuestos, menos un cargo por cancelación de US$250 más 16% de IVA (US$290 en total).",
    "89 days or fewer before arrival: no refund. The amount you paid, less the same US$290 fee, becomes a credit toward a new stay at the same property. The new stay must begin within one year of your original arrival date. The credit cannot be used at any other property.": "89 días o menos antes de la llegada: no hay reembolso. El monto pagado, menos el mismo cargo de US$290, se convierte en un crédito para una nueva estancia en la misma propiedad. La nueva estancia debe comenzar dentro de un año a partir de tu fecha de llegada original. El crédito no puede usarse en ninguna otra propiedad.",
    // notices
    "You left the payment page before paying. You can continue below when you are ready.": "Saliste de la página de pago antes de pagar. Puedes continuar abajo cuando estés listo.",
    "This stay can't be booked online right now. Please go back and choose different dates or another property, or email info@micasadirect.com.": "Esta estancia no se puede reservar en línea en este momento. Regresa y elige otras fechas u otra propiedad, o escribe a info@micasadirect.com.",
    "The two email addresses do not match. Please check them.": "Los dos correos no coinciden. Revísalos.",
    "We couldn't find that gift voucher code. Please check it and try again.": "No encontramos ese código de vale de regalo. Revísalo e intenta de nuevo.",
    "That gift voucher has already been used for another booking.": "Ese vale de regalo ya se usó en otra reserva.",
    "Gift vouchers are for stays of 2 nights or more.": "Los vales de regalo son para estancias de 2 noches o más.",
    "Gift vouchers are for stays that start by December 31, 2027.": "Los vales de regalo son para estancias que empiecen a más tardar el 31 de diciembre de 2027.",
    "The gift voucher can't be used on this stay.": "El vale de regalo no se puede usar en esta estancia.",
    "Gift vouchers can't be used just yet. Please try again soon.": "Todavía no se pueden usar vales de regalo. Intenta de nuevo pronto.",
    "Gift voucher applied: $50 off your stay.": "Vale de regalo aplicado: US$50 de descuento en tu estancia.",
    "We couldn't apply that gift voucher just now. Please try again in a moment.": "No pudimos aplicar ese vale de regalo en este momento. Intenta de nuevo en un momento.",
    "Automatic checks paused to limit requests.": "Las revisiones automáticas se pausaron para limitar solicitudes.",
    "Automatic checks stopped because the server asked this page to slow down.": "Las revisiones automáticas se detuvieron porque el servidor pidió ir más despacio.",
    "Automatic checks are off because this tab cannot save its progress.": "Las revisiones automáticas están apagadas porque esta pestaña no puede guardar su avance.",
    "Automatic checks stopped because the last reply could not be read.": "Las revisiones automáticas se detuvieron porque no se pudo leer la última respuesta.",
    "Automatic checks stopped after a failed status check.": "Las revisiones automáticas se detuvieron después de una revisión fallida.",
    "Automatic checks stopped.": "Las revisiones automáticas se detuvieron.",
    // price lines
    "Accommodation": "Hospedaje", "Weekly discount": "Descuento semanal", "Monthly discount": "Descuento mensual",
    "Length-of-stay discount": "Descuento por estancia larga", "Gift voucher": "Vale de regalo", "Taxes": "Impuestos", "Cleaning fee": "Limpieza", "Cleaning Fee": "Limpieza",
    "This clears this page only.": "Esto solo limpia esta página.", "Start a new booking…": "Empezar una nueva reserva…",
    "This only clears this page. It does not cancel a booking or a payment, and this page will no longer be able to show its status.": "Esto solo limpia esta página. No cancela ninguna reserva ni pago, y esta página ya no podrá mostrar su estado.",
    "Checking the price…": "Revisando el precio…",
    // wait tips (from our Bucerías guide)
    "The beach": "La playa", "One long, wide sandy beach on the bay. The water is generally calm: good for swimming, paddleboarding and long walks.": "Una playa larga y ancha de arena en la bahía. El agua suele estar tranquila: buena para nadar, hacer paddle y dar largas caminatas.",
    "Sunsets": "Atardeceres", "Sunsets over the bay are the daily event.": "Los atardeceres sobre la bahía son el evento del día.",
    "Getting here": "Cómo llegar", "Fly into Puerto Vallarta (PVR). Bucerías is roughly half an hour north of the airport by road.": "Vuela a Puerto Vallarta (PVR). Bucerías está a una media hora al norte del aeropuerto por carretera.",
    "Getting around": "Cómo moverte", "Most things are a walk away. Taxis are easy to find, and local buses run to the neighbouring towns.": "Casi todo queda a pie. Es fácil encontrar taxi y los camiones locales van a los pueblos vecinos.",
    "The town": "El pueblo", "The centro has the plaza, the church and the market stalls. Across the footbridge is the Zona Dorada, with galleries, cafés and restaurants.": "En el centro están la plaza, la iglesia y los puestos del mercado. Cruzando el puente peatonal está la Zona Dorada, con galerías, cafés y restaurantes.",
    "Whale season": "Temporada de ballenas", "December to March, humpback whales come into Banderas Bay and can often be seen from shore.": "De diciembre a marzo, las ballenas jorobadas entran a Bahía de Banderas y muchas veces se ven desde la orilla.",
    "Good to know": "Bueno saber", "The currency is the Mexican peso. Cards are widely accepted, but small shops, taxis and market stalls prefer cash.": "La moneda es el peso mexicano. Las tarjetas se aceptan en muchos lugares, pero las tienditas, los taxis y los puestos prefieren efectivo.",
    "Ask us": "Pregúntanos", "We live here, and we are glad to suggest where to eat and what to do for your dates.": "Vivimos aquí y con gusto te recomendamos dónde comer y qué hacer en tus fechas.",
    // split.html / split.js
    "Your two homes": "Tus dos casas", "Total for both homes": "Total de ambas casas", "One form for both homes.": "Un solo formulario para ambas casas.",
    "Two bookings, each with its own terms": "Dos reservas, cada una con sus propias condiciones", "Cancellation policy (each home)": "Política de cancelación (cada casa)",
    "Continue to payment": "Continuar al pago",
    "Next you pay for each home on Stripe's secure page, one after the other. Both homes are held for you while you pay. We never see your card number.": "Después pagas cada casa en la página segura de Stripe, una tras otra. Ambas casas quedan apartadas mientras pagas. Nunca vemos el número de tu tarjeta.",
    "Book both homes": "Reserva ambas casas", "Checking both homes and their prices…": "Revisando ambas casas y sus precios…",
    "Check both homes and the total, then enter your details once. Nothing is charged at this step.": "Revisa ambas casas y el total, y luego escribe tus datos una sola vez. En este paso no se cobra nada.",
    "Holding both homes for you.": "Apartando ambas casas para ti.", "See each home": "Ver cada casa", "See this home": "Ver esta casa",
    "This booking link is not complete": "Este enlace de reserva está incompleto", "Please go back to the search and choose the two homes again.": "Regresa a la búsqueda y vuelve a elegir las dos casas.",
    "Please try again later, or email info@micasadirect.com.": "Intenta de nuevo más tarde o escribe a info@micasadirect.com.",
    "We couldn't start these bookings": "No pudimos empezar estas reservas", "We couldn't open the payment page": "No pudimos abrir la página de pago",
    "Your browser blocked this step": "Tu navegador bloqueó este paso",
    "This page needs to keep your booking in this tab (session storage). Please allow it, or book each home separately.": "Esta página necesita guardar tu reserva en esta pestaña (almacenamiento de sesión). Permítelo o reserva cada casa por separado.",
    "These are two separate bookings, each with its own price and terms. You pay for each home separately, one after the other. If you don't complete the second booking, your first booking still stands under its own terms.": "Son dos reservas separadas, cada una con su propio precio y condiciones. Pagas cada casa por separado, una tras otra. Si no completas la segunda reserva, tu primera reserva sigue vigente con sus propias condiciones.",
    "With a deposit, we save your card securely with Stripe and charge that home's balance automatically on its date. We email you a receipt.": "Con un depósito, guardamos tu tarjeta de forma segura con Stripe y cobramos el saldo de esa casa automáticamente en su fecha. Te enviamos un recibo por correo.",
    "One of these homes can't be booked online right now. Please go back and choose another pair, or email info@micasadirect.com.": "Una de estas casas no se puede reservar en línea en este momento. Regresa y elige otro par, o escribe a info@micasadirect.com.",
    "One of these homes is no longer free for these dates. Please go back and search again.": "Una de estas casas ya no está libre en estas fechas. Regresa y busca de nuevo.",
    "Please check your name, email and phone number.": "Revisa tu nombre, correo y teléfono.",
    "Please tick the box to confirm you understand these are two separate bookings.": "Marca la casilla para confirmar que entiendes que son dos reservas separadas.",
    "This page was open too long and the prices need checking again. Please reload the page.": "Esta página estuvo abierta mucho tiempo y hay que revisar los precios de nuevo. Vuelve a cargar la página.",
    "Too many booking attempts from this connection. Please wait a few minutes and try again.": "Demasiados intentos de reserva desde esta conexión. Espera unos minutos e intenta de nuevo.",
    "We couldn't continue with these bookings just now. Nothing was charged. Please try again in a moment, or email info@micasadirect.com.": "No pudimos continuar con estas reservas en este momento. No se cobró nada. Intenta de nuevo en un momento o escribe a info@micasadirect.com.",
    // manage.html / manage.js
    "Find my booking": "Buscar mi reserva", "My booking": "Mi reserva", "Checking…": "Revisando…",
    "Enter the booking reference from your confirmation email and the email address you booked with.": "Escribe la referencia de reservación de tu correo de confirmación y el correo con el que reservaste.",
    "Booking reference": "Referencia de la reservación", "Home": "Propiedad", "Check-in": "Llegada (check-in)", "Check-out": "Salida (check-out)", "Nights": "Noches",
    "Price": "Precio", "Pay the balance": "Pagar el saldo", "Need to change or cancel?": "¿Necesitas cambiar o cancelar?",
    "Send us a request and we will reply by email. The cancellation policy in your confirmation email applies.": "Envíanos una solicitud y te respondemos por correo. Aplica la política de cancelación de tu correo de confirmación.",
    "Request a change": "Solicitar un cambio", "Request cancellation": "Solicitar la cancelación", "Questions?": "¿Preguntas?", "Look up another booking": "Buscar otra reserva",
    "Your booking is confirmed.": "Tu reserva está confirmada.", "This booking was cancelled.": "Esta reserva fue cancelada.", "Your MiCasaDirect home": "Tu casa de MiCasaDirect",
    "Please check the booking reference (it starts with MV-) and the email address.": "Revisa la referencia de reservación (empieza con MV-) y el correo.",
    "We could not find a confirmed booking with that reference and email. Check both against your confirmation email. If you paid in the last few minutes, your booking may still be confirming.": "No encontramos una reserva confirmada con esa referencia y ese correo. Compáralos con tu correo de confirmación. Si pagaste en los últimos minutos, tu reserva todavía puede estar confirmándose.",
    "Too many tries. Please wait a few minutes and try again.": "Demasiados intentos. Espera unos minutos e intenta de nuevo.",
    "We could not check right now. Please try again in a moment.": "No pudimos revisar en este momento. Intenta de nuevo en un momento.",
    "This balance cannot be paid online right now. Please write to info@micasadirect.com.": "Este saldo no se puede pagar en línea en este momento. Escribe a info@micasadirect.com.",
    "We have received your balance payment. It can take a few minutes to show here.": "Recibimos el pago de tu saldo. Puede tardar unos minutos en aparecer aquí.",
    "Thank you, your balance payment went through. Your booking is now paid in full, and we will email you a receipt in the next few minutes.": "Gracias, el pago de tu saldo se realizó. Tu reserva ya está pagada por completo y te enviaremos un recibo por correo en los próximos minutos.",
    "Refund: being arranged. We will confirm by email.": "Reembolso: en proceso. Te lo confirmaremos por correo.", "Refund: none under the cancellation policy.": "Reembolso: no aplica según la política de cancelación.",
    "Refund: a partial refund has been made.": "Reembolso: se hizo un reembolso parcial.", "Refund: a full refund has been made.": "Reembolso: se hizo un reembolso total."
  };
  var R = [
    [/^Book Direct discount \((\d+(?:\.\d+)?)% off the Airbnb (total|price)\)$/, function (m) { return "Descuento por reservar directo (" + m[1] + "% menos que el " + (m[2] === "total" ? "total" : "precio") + " de Airbnb)"; }],
    [/^Book Direct discount \((\d+(?:\.\d+)?)%\)$/, function (m) { return "Descuento por reservar directo (" + m[1] + "%)"; }],
    [/^Total \(([A-Z]{3})\)$/, function (m) { return "Total (" + m[1] + ")"; }],
    [/^Total for your stay: (.+)$/, function (m) { return "Total de tu estancia: " + m[1]; }],
    [/^Total paid: (.+)$/, function (m) { return "Total pagado: " + m[1]; }],
    [/^You save (.+) compared with booking this home on Airbnb \(taxes included\)\.$/, function (m) { return "Ahorras " + m[1] + " frente a reservar esta casa en Airbnb (impuestos incluidos)."; }],
    [/^You save (.+) compared with booking these homes on Airbnb \(taxes included\)\.$/, function (m) { return "Ahorras " + m[1] + " frente a reservar estas casas en Airbnb (impuestos incluidos)."; }],
    [/^You saved (.+) by booking direct instead of Airbnb\.$/, function (m) { return "Ahorraste " + m[1] + " por reservar directo en lugar de Airbnb."; }],
    [/^Your booking is confirmed and your payment was received\.(?: Booking reference: (MV-[A-Z0-9]+)\.)? A confirmation email is on its way\.$/, function (m) { return "Tu reserva está confirmada y recibimos tu pago." + (m[1] ? " Referencia de la reservación: " + m[1] + "." : "") + " Tu correo de confirmación va en camino."; }],
    [/^We could not confirm this booking automatically\. Please do not pay again\. Our team will review it; you can write to (\S+) with the support code shown below\.$/, function (m) { return "No pudimos confirmar esta reserva automáticamente. Por favor no vuelvas a pagar. Nuestro equipo la revisará; puedes escribir a " + m[1] + " con el código de soporte que aparece abajo."; }],
    [/^If you completed a payment, you will receive an email from us\. If in doubt, write to (\S+)\.$/, function (m) { return "Si completaste un pago, recibirás un correo de nuestra parte. Si tienes dudas, escribe a " + m[1] + "."; }],
    [/^Support code: (.+)$/, function (m) { return "Código de soporte: " + m[1]; }],
    [/^(We sent|We will send) your confirmation to (\S+)\. If that address is not right, write to (\S+) with your booking reference\.$/, function (m) { return (m[1] === "We sent" ? "Enviamos tu confirmación a " : "Enviaremos tu confirmación a ") + m[2] + ". Si ese correo no es correcto, escribe a " + m[3] + " con tu referencia de reservación."; }],
    [/^I have read and accept the cancellation policy above and the booking terms \(version (.+)\)\.$/, function (m) { return "Leí y acepto la política de cancelación de arriba y las condiciones de reserva (versión " + m[1] + ")."; }],
    [/^I understand these are two separate bookings, and I accept each home's cancellation policy above and the booking terms \(version (.+)\)\.$/, function (m) { return "Entiendo que son dos reservas separadas y acepto la política de cancelación de cada casa y las condiciones de reserva (versión " + m[1] + ")."; }],
    [/^Pay 50% today \((.+)\), and the balance of (.+) on (.+)$/, function (m) { return "Paga 50% hoy (" + m[1] + ") y el saldo de " + m[2] + " el " + m[3]; }],
    [/^Pay the full amount today \((.+)\)$/, function (m) { return "Paga el total hoy (" + m[1] + ")"; }],
    [/^Today you pay (.+)\. The balance of (.+) is charged to the same card on (.+)\.$/, function (m) { return "Hoy pagas " + m[1] + ". El saldo de " + m[2] + " se cobra a la misma tarjeta el " + m[3] + "."; }],
    [/^Paid today: (.+)\. The balance of (.+) will be charged to the same card on (.+)\. We will email you a receipt\.$/, function (m) { return "Pagado hoy: " + m[1] + ". El saldo de " + m[2] + " se cobrará a la misma tarjeta el " + m[3] + ". Te enviaremos un recibo por correo."; }],
    [/^Deposit paid: (.+?)\.(.*)$/, function (m) { return "Depósito pagado: " + m[1] + "." + depRest(m[2]); }],
    [/^Refunded: (.+) to the card you paid with\.$/, function (m) { return "Reembolsado: " + m[1] + " a la tarjeta con la que pagaste."; }],
    [/^How would you like to pay for (.+)\?$/, function (m) { return "¿Cómo quieres pagar " + m[1] + "?"; }],
    [/^(Studio|\d+ BR)(?: • (\d+(?:\.\d+)?) Bath)?(?: • (.+))?$/, function (m) { var p = [m[1] === "Studio" ? "Estudio" : m[1].replace(" BR", m[1] === "1 BR" ? " recámara" : " recámaras")]; if (m[2]) p.push(m[2] + (m[2] === "1" ? " baño" : " baños")); if (m[3]) p.push(m[3]); return p.join(" • "); }],
    [/^Home (\d)$/, function (m) { return "Casa " + m[1]; }],
    [/^Home (\d) of (\d)$/, function (m) { return "Casa " + m[1] + " de " + m[2]; }],
    [/^I understand these are three separate bookings, and I accept each home's cancellation policy above and the booking terms \(version (.+)\)\.$/, function (m) { return "Entiendo que son tres reservas separadas y acepto la política de cancelación de cada casa y las condiciones de reserva (versión " + m[1] + ")."; }],
    [/^Property (\d+)$/, function (m) { return "Propiedad " + m[1]; }],
    [/^(\d+) nights?$/, function (m) { return m[1] + (m[1] === "1" ? " noche" : " noches"); }],
    [/^(\d+) guests?$/, function (m) { return m[1] + (m[1] === "1" ? " huésped" : " huéspedes"); }],
    [/^(.+) – (.+) · (\d+) nights?$/, function (m) { return m[1] + " – " + m[2] + " · " + m[3] + (m[3] === "1" ? " noche" : " noches"); }],
    [/^(.+) · (.+) to (.+) · (\d+) nights? · (\d+) guests?$/, function (m) { return m[1] + " · " + m[2] + " al " + m[3] + " · " + m[4] + (m[4] === "1" ? " noche" : " noches") + " · " + m[5] + (m[5] === "1" ? " huésped" : " huéspedes"); }],
    [/^(.+): (-?US\$[\d,.]+)$/, function (m) { var t = tr(m[1]); return typeof t === "string" ? t + ": " + m[2] : null; }],
    [/^We couldn't continue with this booking\. Please try again in a moment\. (.*)$/, function () { return "No pudimos continuar con esta reserva. Intenta de nuevo en un momento. " + HELP; }],
    [/^We couldn't save your details\. Please check them and try again\. (.*)$/, function () { return "No pudimos guardar tus datos. Revísalos e intenta de nuevo. " + HELP; }],
    [/^We couldn't open the payment page\. Nothing was charged\. Please try again in a moment\. (.*)$/, function () { return "No pudimos abrir la página de pago. No se cobró nada. Intenta de nuevo en un momento. " + HELP; }],
    [/^Hi! I have a question about booking/, function () { return null; }],
    // screen-reader announcement: "<title>. <notice>" -- both halves translated, or neither
    [/^([^.]{2,80})\. (.{4,})$/, function (m) { var a = tr(m[1]), b = tr(m[2]); return typeof a === "string" && typeof b === "string" ? a + ". " + b : undefined; }]
  ];
  var HELP = "Si sigue pasando, escribe a " + C + " con el código de soporte de abajo.";
  function depRest(rest) {
    var r = rest.trim(), m;
    if (!r) return "";
    if ((m = /^Balance paid: (.+)\. Your booking is paid in full\.$/.exec(r))) return " Saldo pagado: " + m[1] + ". Tu reserva está pagada por completo.";
    if ((m = /^The balance of (.+) is due\. The card on file was declined, so please pay it here\.$/.exec(r))) return " El saldo de " + m[1] + " está pendiente. La tarjeta guardada fue rechazada, así que por favor págalo aquí.";
    if ((m = /^The balance of (.+) will be charged to the same card on (.+)\.$/.exec(r))) return " El saldo de " + m[1] + " se cobrará a la misma tarjeta el " + m[2] + ".";
    return " " + r;
  }
  var ES_VALUES = null;
  function isSpanish(t) { if (!ES_VALUES) { ES_VALUES = new Set(); for (var k in D) ES_VALUES.add(D[k]); } return ES_VALUES.has(t); }
  function tr(t) {
    if (Object.prototype.hasOwnProperty.call(D, t)) return D[t];
    for (var i = 0; i < R.length; i++) { var m = R[i][0].exec(t); if (m) { var out = R[i][1](m); if (typeof out === "string") return out; if (out === null) return null; } }
    return undefined;
  }
  window.__mvMissing = [];
  function textNode(n) {
    var v = n.nodeValue; if (!v) return;
    var t = v.trim(); if (!t || t.length < 2 || isSpanish(t) || !/[A-Za-z]{2}/.test(t)) return;
    var x = tr(t);
    if (typeof x === "string") { if (x !== t) n.nodeValue = v.replace(t, x); }
    else if (x === undefined && window.__mvMissing.indexOf(t) < 0 && window.__mvMissing.length < 200) window.__mvMissing.push(t);
  }
  var ATTRS = ["aria-label", "placeholder", "title", "alt"];
  function skip(el) { return el.closest && el.closest("script,style,noscript,.notranslate,#mvLang"); }
  function element(el) {
    if (skip(el)) return;
    for (var i = 0; i < ATTRS.length; i++) {
      var v = el.getAttribute(ATTRS[i]); if (!v) continue;
      var x = tr(v.trim()); if (typeof x === "string" && x !== v) el.setAttribute(ATTRS[i], x);
    }
  }
  function walk(root) {
    if (root.nodeType === 3) { if (root.parentElement && !skip(root.parentElement)) textNode(root); return; }
    if (root.nodeType !== 1) return;
    if (skip(root)) return;
    element(root);
    var w = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, null), n;
    while ((n = w.nextNode())) {
      if (n.nodeType === 3) { if (n.parentElement && !skip(n.parentElement)) textNode(n); }
      else element(n);
    }
  }
  function title() { var x = tr(document.title); if (typeof x === "string" && x !== document.title) document.title = x; }
  var busy = false;
  var mo = new MutationObserver(function (list) {
    if (busy) return; busy = true;
    try {
      for (var i = 0; i < list.length; i++) {
        var r = list[i];
        if (r.type === "characterData") { if (r.target.parentElement && !skip(r.target.parentElement)) textNode(r.target); }
        else if (r.type === "attributes") element(r.target);
        else for (var j = 0; j < r.addedNodes.length; j++) walk(r.addedNodes[j]);
      }
      title();
    } finally { busy = false; }
  });
  function start() {
    walk(document.body); title();
    mo.observe(document.documentElement, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ATTRS });
  }
  if (document.body) start(); else document.addEventListener("DOMContentLoaded", start);
})();
