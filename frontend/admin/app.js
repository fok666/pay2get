// Admin panel: Cognito Hosted UI login (Authorization Code + PKCE + state),
// token refresh, safe DOM rendering, and direct-to-S3 content uploads.
const apiBaseUrl = window.APP_CONFIG?.apiBaseUrl ?? "/api";
const cognitoDomain = window.APP_CONFIG?.cognitoDomain ?? "";
const cognitoClientId = window.APP_CONFIG?.cognitoClientId ?? "";
const cognitoRedirectUri =
  window.APP_CONFIG?.cognitoRedirectUri || `${window.location.origin}/admin/`;

const SESSION_KEY = "pay2dl_admin_session";
const PKCE_VERIFIER_KEY = "pay2dl_pkce_verifier";
const OAUTH_STATE_KEY = "pay2dl_oauth_state";

const authStatusEl = document.getElementById("auth-status");
const signoutBtn = document.getElementById("signout-btn");
const appEl = document.getElementById("admin-app");
const form = document.getElementById("offer-form");
const formErrorEl = document.getElementById("form-error");
const saveOfferBtn = document.getElementById("save-offer-btn");
const resetFormBtn = document.getElementById("reset-form");
const tbody = document.getElementById("offers-tbody");
const fileInput = document.getElementById("file-input");
const uploadStatus = document.getElementById("upload-status");

let refreshPromise = null;

function base64UrlEncode(buffer) {
  return btoa(String.fromCharCode(...new Uint8Array(buffer)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

async function sha256(input) {
  const data = new TextEncoder().encode(input);
  return crypto.subtle.digest("SHA-256", data);
}

function randomString(length = 64) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return base64UrlEncode(bytes.buffer);
}

function getSession() {
  const raw = sessionStorage.getItem(SESSION_KEY);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    sessionStorage.removeItem(SESSION_KEY);
    return null;
  }
}

function setSession(tokens) {
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(tokens));
}

function showFormError(msg) {
  formErrorEl.textContent = msg;
  formErrorEl.classList.remove("hidden");
}

function clearFormError() {
  formErrorEl.textContent = "";
  formErrorEl.classList.add("hidden");
}

async function redirectToLogin() {
  const verifier = randomString();
  const state = randomString(32);
  sessionStorage.setItem(PKCE_VERIFIER_KEY, verifier);
  sessionStorage.setItem(OAUTH_STATE_KEY, state);
  const challenge = base64UrlEncode(await sha256(verifier));
  const params = new URLSearchParams({
    client_id: cognitoClientId,
    response_type: "code",
    scope: "openid email profile",
    redirect_uri: cognitoRedirectUri,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  window.location.href = `${cognitoDomain}/oauth2/authorize?${params.toString()}`;
}

async function exchangeCodeForTokens(code, returnedState) {
  const expectedState = sessionStorage.getItem(OAUTH_STATE_KEY);
  const verifier = sessionStorage.getItem(PKCE_VERIFIER_KEY);
  sessionStorage.removeItem(OAUTH_STATE_KEY);
  sessionStorage.removeItem(PKCE_VERIFIER_KEY);

  if (!expectedState || returnedState !== expectedState) {
    throw new Error("OAuth state mismatch. Please reload and sign in again.");
  }

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    client_id: cognitoClientId,
    code,
    redirect_uri: cognitoRedirectUri,
    code_verifier: verifier ?? "",
  });
  const res = await fetch(`${cognitoDomain}/oauth2/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  if (!res.ok) throw new Error(`Token exchange failed: ${await res.text()}`);
  const tokens = await res.json();
  setSession(tokens);
  history.replaceState({}, "", cognitoRedirectUri);
}

async function refreshSession() {
  if (refreshPromise) return refreshPromise;
  refreshPromise = (async () => {
    const session = getSession();
    if (!session || !session.refresh_token) return false;
    try {
      const body = new URLSearchParams({
        grant_type: "refresh_token",
        client_id: cognitoClientId,
        refresh_token: session.refresh_token,
      });
      const res = await fetch(`${cognitoDomain}/oauth2/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body,
      });
      if (!res.ok) return false;
      const refreshed = await res.json();
      setSession({
        ...session,
        ...refreshed,
        refresh_token: refreshed.refresh_token || session.refresh_token,
      });
      return true;
    } catch {
      return false;
    } finally {
      refreshPromise = null;
    }
  })();
  return refreshPromise;
}

function signOut() {
  sessionStorage.removeItem(SESSION_KEY);
  sessionStorage.removeItem(PKCE_VERIFIER_KEY);
  sessionStorage.removeItem(OAUTH_STATE_KEY);
  const params = new URLSearchParams({ client_id: cognitoClientId, logout_uri: cognitoRedirectUri });
  window.location.href = `${cognitoDomain}/logout?${params.toString()}`;
}

async function authedFetch(path, init = {}) {
  const doFetch = (token) =>
    fetch(`${apiBaseUrl}${path}`, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        ...(init.headers ?? {}),
      },
    });

  const session = getSession();
  if (!session || !session.id_token) {
    throw new Error("Not authenticated");
  }

  let res = await doFetch(session.id_token);
  if (res.status === 401) {
    const refreshed = await refreshSession();
    if (refreshed) {
      const updated = getSession();
      if (updated && updated.id_token) {
        res = await doFetch(updated.id_token);
      }
    }
    if (res.status === 401) {
      signOut();
      throw new Error("Session expired");
    }
  }
  return res;
}

async function readErrorMessage(res, fallback) {
  try {
    const data = await res.json();
    if (data && typeof data.message === "string") return data.message;
  } catch {
    // Ignore non-JSON error body
  }
  return `${fallback} (${res.status})`;
}

async function init() {
  const urlParams = new URLSearchParams(window.location.search);
  const oauthError = urlParams.get("error");
  if (oauthError) {
    const desc = urlParams.get("error_description") || oauthError;
    authStatusEl.textContent = `Sign-in error: ${desc}`;
    return;
  }

  const code = urlParams.get("code");
  const state = urlParams.get("state");

  if (code) {
    authStatusEl.textContent = "Signing in…";
    await exchangeCodeForTokens(code, state);
  }

  const session = getSession();
  if (!session || !session.id_token) {
    authStatusEl.textContent = "Redirecting to sign-in…";
    await redirectToLogin();
    return;
  }

  authStatusEl.textContent = "Signed in.";
  signoutBtn.classList.remove("hidden");
  appEl.classList.remove("hidden");
  await loadOffers();
}

async function loadOffers() {
  const res = await authedFetch("/admin/offers");
  if (!res.ok) {
    showFormError(await readErrorMessage(res, "Failed to load offers"));
    return;
  }
  const { offers } = await res.json();
  tbody.textContent = "";

  for (const offer of offers) {
    const tr = document.createElement("tr");

    const titleTd = document.createElement("td");
    titleTd.textContent = offer.title ?? "";

    const priceTd = document.createElement("td");
    priceTd.textContent = `${offer.priceCurrency} ${offer.priceValue}`;

    const activeTd = document.createElement("td");
    activeTd.textContent = offer.active ? "Yes" : "No";

    const actionsTd = document.createElement("td");

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "button";
    editBtn.textContent = "Edit";
    editBtn.addEventListener("click", () => fillForm(offer));

    const deleteBtn = document.createElement("button");
    deleteBtn.type = "button";
    deleteBtn.className = "button";
    deleteBtn.style.background = "#f87171";
    deleteBtn.style.marginLeft = "0.4rem";
    deleteBtn.textContent = "Delete";
    deleteBtn.addEventListener("click", () => deleteOffer(offer.offerId));

    actionsTd.append(editBtn, deleteBtn);
    tr.append(titleTd, priceTd, activeTd, actionsTd);
    tbody.appendChild(tr);
  }
}

function fillForm(offer) {
  clearFormError();
  document.getElementById("offerId").value = offer.offerId;
  document.getElementById("title").value = offer.title ?? "";
  document.getElementById("description").value = offer.description ?? "";
  document.getElementById("priceValue").value = offer.priceValue ?? "";
  document.getElementById("priceCurrency").value = offer.priceCurrency ?? "USD";
  document.getElementById("s3Key").value = offer.s3Key ?? "";
  document.getElementById("active").checked = offer.active !== false;
  fileInput.value = "";

  if (offer.s3Key) {
    uploadStatus.className = "";
    uploadStatus.textContent = `Attached: ${offer.s3Key}`;
  } else {
    uploadStatus.className = "hidden";
  }
}

async function deleteOffer(offerId) {
  if (!confirm("Delete this offer?")) return;
  clearFormError();
  const res = await authedFetch(`/admin/offers/${encodeURIComponent(offerId)}`, {
    method: "DELETE",
  });
  if (!res.ok) {
    showFormError(await readErrorMessage(res, "Failed to delete offer"));
    return;
  }
  await loadOffers();
}

fileInput.addEventListener("change", async () => {
  const file = fileInput.files[0];
  if (!file) return;

  clearFormError();
  uploadStatus.className = "";
  uploadStatus.textContent = "Requesting upload URL…";

  const contentType = file.type || "application/octet-stream";

  try {
    const res = await authedFetch("/admin/uploads", {
      method: "POST",
      body: JSON.stringify({
        fileName: file.name,
        contentType,
        contentLength: file.size,
      }),
    });
    if (!res.ok) {
      uploadStatus.className = "error";
      uploadStatus.textContent = await readErrorMessage(res, "Could not request upload URL");
      return;
    }

    const { uploadUrl, s3Key } = await res.json();
    uploadStatus.textContent = "Uploading…";

    const putRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "Content-Type": contentType },
      body: file,
    });
    if (!putRes.ok) {
      uploadStatus.className = "error";
      uploadStatus.textContent = `Upload failed (${putRes.status}).`;
      return;
    }

    document.getElementById("s3Key").value = s3Key;
    uploadStatus.className = "";
    uploadStatus.textContent = `Uploaded: ${s3Key}`;
  } catch (err) {
    uploadStatus.className = "error";
    uploadStatus.textContent = err.message || "Upload failed.";
  }
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
  clearFormError();

  const offerId = document.getElementById("offerId").value;
  const payload = {
    title: document.getElementById("title").value,
    description: document.getElementById("description").value,
    priceValue: document.getElementById("priceValue").value,
    priceCurrency: document.getElementById("priceCurrency").value,
    s3Key: document.getElementById("s3Key").value,
    active: document.getElementById("active").checked,
  };
  if (!payload.s3Key) {
    showFormError("Please upload a content file first.");
    return;
  }

  saveOfferBtn.disabled = true;
  saveOfferBtn.textContent = "Saving…";
  try {
    const res = offerId
      ? await authedFetch(`/admin/offers/${encodeURIComponent(offerId)}`, {
          method: "PUT",
          body: JSON.stringify(payload),
        })
      : await authedFetch("/admin/offers", {
          method: "POST",
          body: JSON.stringify(payload),
        });

    if (!res.ok) {
      showFormError(await readErrorMessage(res, "Failed to save offer"));
      return;
    }

    resetFormBtn.click();
    await loadOffers();
  } catch (err) {
    showFormError(err.message || "Failed to save offer");
  } finally {
    saveOfferBtn.disabled = false;
    saveOfferBtn.textContent = "Save offer";
  }
});

resetFormBtn.addEventListener("click", () => {
  form.reset();
  clearFormError();
  document.getElementById("offerId").value = "";
  document.getElementById("s3Key").value = "";
  uploadStatus.className = "hidden";
});

signoutBtn.addEventListener("click", signOut);

init().catch((err) => {
  console.error(err);
  authStatusEl.textContent = `Error: ${err.message}`;
});
