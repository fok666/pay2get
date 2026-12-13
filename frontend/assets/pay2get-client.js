(function (globalScope) {
  const SDK_SCRIPT_SELECTOR = 'script[data-pay2get-paypal-sdk="true"]';

  class Pay2GetClient {
    constructor(options = {}) {
      const rawBase = options.apiBaseUrl || "/api";
      this.apiBaseUrl = String(rawBase).replace(/\/+$/, "") || "/api";
      this._configPromise = null;
      this._sdkState = null;
    }

    async _request(path, init = {}) {
      const res = await fetch(`${this.apiBaseUrl}${path}`, init);
      const data = await res.json().catch(() => null);
      if (!res.ok) {
        const message =
          data && typeof data.message === "string"
            ? data.message
            : `Request failed (${res.status})`;
        const err = new Error(message);
        err.status = res.status;
        err.payload = data;
        throw err;
      }
      return data;
    }

    getConfig() {
      if (!this._configPromise) {
        this._configPromise = this._request("/config").catch((err) => {
          this._configPromise = null;
          throw err;
        });
      }
      return this._configPromise;
    }

    async listOffers() {
      const data = await this._request("/offers");
      return Array.isArray(data && data.offers) ? data.offers : [];
    }

    createOrder(offerId) {
      return this._request("/paypal/orders", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ offerId }),
      });
    }

    captureOrder(orderId) {
      return this._request("/paypal/orders/capture", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ orderId }),
      });
    }

    loadPayPalSdk({ clientId, currency = "USD" } = {}) {
      if (!clientId) {
        return Promise.reject(new Error("PayPal clientId is not configured"));
      }
      const normalizedCurrency = String(currency || "USD").trim().toUpperCase();

      if (
        this._sdkState &&
        this._sdkState.clientId === clientId &&
        this._sdkState.currency === normalizedCurrency &&
        this._sdkState.promise
      ) {
        return this._sdkState.promise;
      }

      const existing = document.querySelectorAll(SDK_SCRIPT_SELECTOR);
      for (const el of existing) {
        el.remove();
      }
      if (globalScope.paypal) {
        try {
          delete globalScope.paypal;
        } catch {
          globalScope.paypal = undefined;
        }
      }

      const promise = new Promise((resolve, reject) => {
        const script = document.createElement("script");
        script.setAttribute("data-pay2get-paypal-sdk", "true");
        script.src =
          "https://www.paypal.com/sdk/js" +
          `?client-id=${encodeURIComponent(clientId)}` +
          `&currency=${encodeURIComponent(normalizedCurrency)}` +
          "&intent=capture";
        script.onload = () => {
          if (!globalScope.paypal) {
            this._sdkState = null;
            reject(new Error("PayPal SDK loaded without window.paypal"));
            return;
          }
          resolve(globalScope.paypal);
        };
        script.onerror = () => {
          this._sdkState = null;
          reject(new Error("Failed to load PayPal SDK"));
        };
        document.head.appendChild(script);
      });

      this._sdkState = { clientId, currency: normalizedCurrency, promise };
      return promise;
    }
  }

  globalScope.Pay2GetClient = Pay2GetClient;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = Pay2GetClient;
  }
})(typeof globalThis !== "undefined" ? globalThis : window);
