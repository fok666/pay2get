// Pay-to-Download storefront: lists offers from the API, handles the PayPal
// Buy flow (create order -> approve -> capture -> show download link).
const { apiBaseUrl, paypalClientId } = window.APP_CONFIG;

const offersEl = document.getElementById("offers");
const modal = document.getElementById("modal");
const modalTitle = document.getElementById("modal-title");
const modalDescription = document.getElementById("modal-description");
const modalPrice = document.getElementById("modal-price");
const paypalContainer = document.getElementById("paypal-button-container");
const downloadResult = document.getElementById("download-result");
const downloadLink = document.getElementById("download-link");
const paymentError = document.getElementById("payment-error");

let paypalSdkLoaded = null;

function loadPayPalSdk() {
  if (paypalSdkLoaded) return paypalSdkLoaded;
  paypalSdkLoaded = new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = `https://www.paypal.com/sdk/js?client-id=${encodeURIComponent(paypalClientId)}&currency=USD`;
    script.onload = resolve;
    script.onerror = reject;
    document.head.appendChild(script);
  });
  return paypalSdkLoaded;
}

async function fetchOffers() {
  try {
    const res = await fetch(`${apiBaseUrl}/offers`);
    if (!res.ok) throw new Error(`Failed to load offers (${res.status})`);
    const { offers } = await res.json();
    renderOffers(offers);
  } catch (err) {
    offersEl.innerHTML = `<p class="error">Could not load offers: ${err.message}</p>`;
  }
}

function renderOffers(offers) {
  if (!offers.length) {
    offersEl.innerHTML = "<p>No offers available right now.</p>";
    return;
  }
  offersEl.innerHTML = "";
  for (const offer of offers) {
    const card = document.createElement("div");
    card.className = "offer-card";
    card.innerHTML = `
      <h3>${escapeHtml(offer.title)}</h3>
      <p>${escapeHtml(offer.description ?? "")}</p>
      <p class="price">${offer.priceCurrency} ${offer.priceValue}</p>
      <button class="button" data-offer-id="${offer.offerId}">Buy now</button>
    `;
    card.querySelector("button").addEventListener("click", () => openCheckout(offer));
    offersEl.appendChild(card);
  }
}

function escapeHtml(str) {
  const div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}

function showPaymentError(msg, orderId) {
  paymentError.innerHTML = "";
  const text = document.createElement("p");
  text.textContent = msg;
  paymentError.appendChild(text);

  if (orderId) {
    const retryBtn = document.createElement("button");
    retryBtn.textContent = "Retry Verification";
    retryBtn.className = "button";
    retryBtn.style.marginTop = "8px";
    retryBtn.addEventListener("click", () => capturePayment(orderId));
    paymentError.appendChild(retryBtn);
  }
  paymentError.classList.remove("hidden");
}

async function capturePayment(orderId) {
  paymentError.classList.add("hidden");
  try {
    const res = await fetch(`${apiBaseUrl}/paypal/orders/capture`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderId }),
    });
    const result = await res.json().catch(() => ({ message: "Server returned non-JSON response" }));
    if (!res.ok) {
      showPaymentError(result.message ?? "Payment verification failed", orderId);
      return;
    }
    paypalContainer.innerHTML = "";
    downloadLink.href = result.downloadUrl;
    downloadResult.classList.remove("hidden");
  } catch (err) {
    console.error("Capture network error", err);
    showPaymentError("Network error while verifying payment. Please click Retry.", orderId);
  }
}

async function openCheckout(offer) {
  modalTitle.textContent = offer.title;
  modalDescription.textContent = offer.description ?? "";
  modalPrice.textContent = `${offer.priceCurrency} ${offer.priceValue}`;
  paypalContainer.innerHTML = "";
  downloadResult.classList.add("hidden");
  paymentError.classList.add("hidden");
  modal.classList.remove("hidden");

  await loadPayPalSdk();

  window.paypal
    .Buttons({
      createOrder: async () => {
        const res = await fetch(`${apiBaseUrl}/paypal/orders`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ offerId: offer.offerId }),
        });
        if (!res.ok) throw new Error("Could not create PayPal order");
        const data = await res.json();
        return data.orderId;
      },
      onApprove: async (data) => {
        await capturePayment(data.orderID);
      },
      onError: (err) => {
        console.error("PayPal SDK error", err);
        showPaymentError("Something went wrong with PayPal. Please try again.");
      },
    })
    .render("#paypal-button-container");
}

document.getElementById("modal-close").addEventListener("click", () => {
  modal.classList.add("hidden");
});

fetchOffers();
