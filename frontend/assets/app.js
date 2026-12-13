// Pay-to-Download storefront powered by window.Pay2GetClient.
const apiBaseUrl = window.APP_CONFIG?.apiBaseUrl ?? "/api";
const client = new window.Pay2GetClient({ apiBaseUrl });

const RECENT_PURCHASES_KEY = "pay2get_recent_purchases";
const MAX_RECENT_PURCHASES = 10;

const offersEl = document.getElementById("offers");
const recentSection = document.getElementById("recent-downloads");
const recentList = document.getElementById("recent-list");
const modal = document.getElementById("modal");
const modalCloseBtn = document.getElementById("modal-close");
const modalTitle = document.getElementById("modal-title");
const modalDescription = document.getElementById("modal-description");
const modalPrice = document.getElementById("modal-price");
const paypalLoading = document.getElementById("paypal-loading");
const paypalContainer = document.getElementById("paypal-button-container");
const downloadResult = document.getElementById("download-result");
const downloadLink = document.getElementById("download-link");
const paymentError = document.getElementById("payment-error");

let activeCheckoutSession = 0;

function getRecentPurchases() {
  try {
    const raw = localStorage.getItem(RECENT_PURCHASES_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveRecentPurchase(entry) {
  try {
    const current = getRecentPurchases().filter((item) => item && item.orderId !== entry.orderId);
    current.unshift(entry);
    localStorage.setItem(
      RECENT_PURCHASES_KEY,
      JSON.stringify(current.slice(0, MAX_RECENT_PURCHASES))
    );
    renderRecentPurchases();
  } catch {
    // Ignore storage quota / private mode failures
  }
}

function renderRecentPurchases() {
  const items = getRecentPurchases();
  recentList.textContent = "";
  if (!items.length) {
    recentSection.classList.add("hidden");
    return;
  }

  for (const item of items) {
    if (!item || !item.downloadUrl) continue;
    const li = document.createElement("li");
    li.className = "recent-item";

    const label = document.createElement("span");
    label.textContent = item.title ? `${item.title} ` : "Digital download ";

    const link = document.createElement("a");
    link.href = item.downloadUrl;
    link.target = "_blank";
    link.rel = "noopener";
    link.className = "button";
    link.textContent = "Download";

    li.appendChild(label);
    li.appendChild(link);
    recentList.appendChild(li);
  }

  recentSection.classList.remove("hidden");
}

function renderOffers(offers) {
  offersEl.textContent = "";
  if (!offers.length) {
    const empty = document.createElement("p");
    empty.textContent = "No offers available right now.";
    offersEl.appendChild(empty);
    return;
  }

  for (const offer of offers) {
    const card = document.createElement("div");
    card.className = "offer-card";

    const title = document.createElement("h3");
    title.textContent = offer.title ?? "";

    const desc = document.createElement("p");
    desc.textContent = offer.description ?? "";

    const price = document.createElement("p");
    price.className = "price";
    price.textContent = `${offer.priceCurrency} ${offer.priceValue}`;

    const btn = document.createElement("button");
    btn.className = "button";
    btn.type = "button";
    btn.dataset.offerId = offer.offerId;
    btn.textContent = "Buy now";
    btn.addEventListener("click", () => openCheckout(offer));

    card.append(title, desc, price, btn);
    offersEl.appendChild(card);
  }
}

async function fetchOffers() {
  try {
    const offers = await client.listOffers();
    renderOffers(offers);
  } catch (err) {
    offersEl.textContent = "";
    const p = document.createElement("p");
    p.className = "error";
    p.textContent = `Could not load offers: ${err.message}`;
    offersEl.appendChild(p);
  }
}

function showPaymentError(msg, orderId, offer) {
  paymentError.textContent = "";
  const text = document.createElement("p");
  text.textContent = msg;
  paymentError.appendChild(text);

  if (orderId) {
    const retryBtn = document.createElement("button");
    retryBtn.type = "button";
    retryBtn.textContent = "Retry Verification";
    retryBtn.className = "button";
    retryBtn.style.marginTop = "8px";
    retryBtn.addEventListener("click", () => capturePayment(orderId, offer, retryBtn));
    paymentError.appendChild(retryBtn);
  }
  paymentError.classList.remove("hidden");
}

async function capturePayment(orderId, offer, triggerBtn) {
  paymentError.classList.add("hidden");
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = "Verifying payment…";
  }
  paypalLoading.textContent = "Verifying payment…";
  paypalLoading.classList.remove("hidden");

  try {
    const result = await client.captureOrder(orderId);
    paypalLoading.classList.add("hidden");
    paypalContainer.textContent = "";
    downloadLink.href = result.downloadUrl;
    downloadResult.classList.remove("hidden");
    saveRecentPurchase({
      orderId: result.orderId || orderId,
      title: offer?.title || "Digital download",
      downloadUrl: result.downloadUrl,
      savedAt: new Date().toISOString(),
    });
  } catch (err) {
    paypalLoading.classList.add("hidden");
    console.error("Capture error", err);
    showPaymentError(err.message || "Payment verification failed. Please click Retry.", orderId, offer);
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = "Retry Verification";
    }
  }
}

async function openCheckout(offer) {
  const sessionId = ++activeCheckoutSession;
  modalTitle.textContent = offer.title ?? "";
  modalDescription.textContent = offer.description ?? "";
  modalPrice.textContent = `${offer.priceCurrency} ${offer.priceValue}`;
  paypalContainer.textContent = "";
  downloadResult.classList.add("hidden");
  paymentError.classList.add("hidden");
  paypalLoading.textContent = "Loading payment options…";
  paypalLoading.classList.remove("hidden");
  modal.classList.remove("hidden");

  try {
    const config = await client.getConfig();
    if (sessionId !== activeCheckoutSession) return;

    if (!config.configured || !config.paypalClientId) {
      paypalLoading.classList.add("hidden");
      showPaymentError("Checkout is not configured yet. Please contact the store owner.");
      return;
    }

    const paypal = await client.loadPayPalSdk({
      clientId: config.paypalClientId,
      currency: offer.priceCurrency || "USD",
    });
    if (sessionId !== activeCheckoutSession) return;

    paypalLoading.classList.add("hidden");
    await paypal
      .Buttons({
        createOrder: async () => {
          const data = await client.createOrder(offer.offerId);
          return data.orderId;
        },
        onApprove: async (data) => {
          await capturePayment(data.orderID, offer);
        },
        onError: (err) => {
          console.error("PayPal SDK error", err);
          showPaymentError("Something went wrong with PayPal. Please try again.");
        },
      })
      .render("#paypal-button-container");
  } catch (err) {
    if (sessionId !== activeCheckoutSession) return;
    paypalLoading.classList.add("hidden");
    console.error("Checkout setup error", err);
    showPaymentError(err.message || "Could not initialize PayPal checkout.");
  }
}

function closeModal() {
  activeCheckoutSession += 1;
  modal.classList.add("hidden");
}

modalCloseBtn.addEventListener("click", closeModal);
modal.addEventListener("click", (e) => {
  if (e.target === modal) closeModal();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !modal.classList.contains("hidden")) {
    closeModal();
  }
});

renderRecentPurchases();
fetchOffers();
