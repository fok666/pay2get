// Admin panel: Cognito Hosted UI login (Authorization Code + PKCE), then
// CRUD against the /admin/offers API and direct-to-S3 uploads for content files.
const { apiBaseUrl, cognitoDomain, cognitoClientId, cognitoRedirectUri } = window.APP_CONFIG;

const SESSION_KEY = "pay2dl_admin_session";
const PKCE_VERIFIER_KEY = "pay2dl_pkce_verifier";

const authStatusEl = document.getElementById("auth-status");
const signoutBtn = document.getElementById("signout-btn");
const appEl = document.getElementById("admin-app");
const form = document.getElementById("offer-form");
const tbody = document.getElementById("offers-tbody");
const fileInput = document.getElementById("file-input");
const uploadStatus = document.getElementById("upload-status");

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
  return raw ? JSON.parse(raw) : null;
}

function setSession(tokens) {
  sessionStorage.setItem(SESSION_KEY, JSON.stringify(tokens));
}

async function redirectToLogin() {
  const verifier = randomString();
  sessionStorage.setItem(PKCE_VERIFIER_KEY, verifier);
  const challenge = base64UrlEncode(await sha256(verifier));
  const params = new URLSearchParams({
    client_id: cognitoClientId,
    response_type: "code",
    scope: "openid email profile",
    redirect_uri: cognitoRedirectUri,
    code_challenge: challenge,
    code_challenge_method: "S256",
  });
  window.location.href = `${cognitoDomain}/oauth2/authorize?${params.toString()}`;
}

async function exchangeCodeForTokens(code) {
  const verifier = sessionStorage.getItem(PKCE_VERIFIER_KEY);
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

function signOut() {
  sessionStorage.removeItem(SESSION_KEY);
  const params = new URLSearchParams({ client_id: cognitoClientId, logout_uri: cognitoRedirectUri });
  window.location.href = `${cognitoDomain}/logout?${params.toString()}`;
}

async function authedFetch(path, init = {}) {
  const session = getSession();
  if (!session) throw new Error("Not authenticated");
  return fetch(`${apiBaseUrl}${path}`, {
    ...init,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${session.id_token}`,
      ...(init.headers ?? {}),
    },
  });
}

async function init() {
  const urlParams = new URLSearchParams(window.location.search);
  const code = urlParams.get("code");

  if (code) {
    authStatusEl.textContent = "Signing in…";
    await exchangeCodeForTokens(code);
  }

  const session = getSession();
  if (!session) {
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
  if (res.status === 401) return signOut();
  const { offers } = await res.json();
  tbody.innerHTML = "";
  for (const offer of offers) {
    const tr = document.createElement("tr");
    tr.innerHTML = `
      <td>${offer.title}</td>
      <td>${offer.priceCurrency} ${offer.priceValue}</td>
      <td>${offer.active ? "Yes" : "No"}</td>
      <td>
        <button data-action="edit" class="button">Edit</button>
        <button data-action="delete" class="button" style="background:#f87171;">Delete</button>
      </td>
    `;
    tr.querySelector('[data-action="edit"]').addEventListener("click", () => fillForm(offer));
    tr.querySelector('[data-action="delete"]').addEventListener("click", () => deleteOffer(offer.offerId));
    tbody.appendChild(tr);
  }
}

function fillForm(offer) {
  document.getElementById("offerId").value = offer.offerId;
  document.getElementById("title").value = offer.title;
  document.getElementById("description").value = offer.description ?? "";
  document.getElementById("priceValue").value = offer.priceValue;
  document.getElementById("priceCurrency").value = offer.priceCurrency;
  document.getElementById("s3Key").value = offer.s3Key ?? "";
  document.getElementById("active").checked = offer.active !== false;
}

async function deleteOffer(offerId) {
  if (!confirm("Delete this offer?")) return;
  await authedFetch(`/admin/offers/${offerId}`, { method: "DELETE" });
  await loadOffers();
}

fileInput.addEventListener("change", async () => {
  const file = fileInput.files[0];
  if (!file) return;
  uploadStatus.textContent = "Requesting upload URL…";
  uploadStatus.classList.remove("hidden");
  const res = await authedFetch("/admin/uploads", {
    method: "POST",
    body: JSON.stringify({ fileName: file.name, contentType: file.type || "application/octet-stream" }),
  });
  const { uploadUrl, s3Key } = await res.json();
  uploadStatus.textContent = "Uploading…";
  const putRes = await fetch(uploadUrl, { method: "PUT", headers: { "Content-Type": file.type }, body: file });
  if (!putRes.ok) {
    uploadStatus.textContent = "Upload failed.";
    return;
  }
  document.getElementById("s3Key").value = s3Key;
  uploadStatus.textContent = `Uploaded: ${s3Key}`;
});

form.addEventListener("submit", async (e) => {
  e.preventDefault();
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
    alert("Please upload a content file first.");
    return;
  }
  if (offerId) {
    await authedFetch(`/admin/offers/${offerId}`, { method: "PUT", body: JSON.stringify(payload) });
  } else {
    await authedFetch("/admin/offers", { method: "POST", body: JSON.stringify(payload) });
  }
  document.getElementById("reset-form").click();
  await loadOffers();
});

document.getElementById("reset-form").addEventListener("click", () => {
  form.reset();
  document.getElementById("offerId").value = "";
  document.getElementById("s3Key").value = "";
  uploadStatus.classList.add("hidden");
});

signoutBtn.addEventListener("click", signOut);

init().catch((err) => {
  console.error(err);
  authStatusEl.textContent = `Error: ${err.message}`;
});
