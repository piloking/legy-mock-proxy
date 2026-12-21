// Minimal LIFF test app page served at /liff-app/<liffId>.
// Simulates what the real LIFF SDK does, without loading it:
// - reads access_token/context_token/feature_token from the hash
//   (in-client detection),
// - getProfile / sendMessages as fetch to the mock api.line.me
//   stand-in (/mock-api/...), Bearer access token,
// - closeWindow / openWindow / iap via the window._liff bridge
//   (postMessage(apiName, featureToken, callbackId, paramsJSON),
//   answer arrives as a same-named event with detail={callbackId,...}),
// - liff://app/<liffId>?feature_token=...&foo=bar&baz=qux
//   navigation. Per APK behaviour the host ignores a navigation
//   addressed to the app already on screen (no re-issue, no
//   restart) and only transitions for a different liffId, carrying
//   every query parameter over. Same-app variants: anchor
//   (#liff-scheme-link, own liffId) and location.assign button
//   (#liff-scheme-assign). Different-app variant: anchor
//   (#liff-scheme-link-other, liffId "mock-other-liff"). The
//   feature_token value here is a dummy ("mock-carried-feature");
//   never put a real one in this page.
// - line://square/createSquare?octid=mock-ref navigation, for QA
//   of the host's in-LIFF line:// interception (open-chat creation
//   screen). Anchor (#line-scheme-link) and location.assign button
//   (#line-scheme-assign) variants, same shape as the liff://
//   triggers. The octid value is a fixed dummy ("mock-ref");
//   never put a real one in this page.
// Results are rendered as text so QA can assert them.
export const LIFF_APP_HTML = `<!doctype html>
<html lang="ja"><head><meta charset="utf-8"><title>モックLIFF</title></head>
<body>
<h1>モックLIFFアプリ</h1>
<p id="status">init</p>
<p id="storage"></p>
<p id="profile"></p>
<p id="result"></p>
<button id="btn-profile" type="button">getProfile</button>
<button id="btn-send" type="button">sendMessages</button>
<button id="btn-iap" type="button">iap</button>
<button id="btn-open" type="button">openWindow</button>
<button id="btn-close" type="button">closeWindow</button>
<a id="liff-scheme-link" href="#">liff://同一アプリ（無視される）</a>
<button id="liff-scheme-assign" type="button">liff://assign同一アプリ（無視される）</button>
<a id="liff-scheme-link-other" href="liff://app/mock-other-liff?feature_token=mock-carried-feature&foo=bar&baz=qux">liff://別アプリへ遷移</a>
<a id="line-scheme-link" href="line://square/createSquare?octid=mock-ref">line://オープンチャット作成へ遷移</a>
<button id="line-scheme-assign" type="button">line://assignオープンチャット作成へ遷移</button>
<script>
const hash = new URLSearchParams(location.hash.replace(/^#/, ""));
const accessToken = hash.get("access_token");
const featureToken = hash.get("feature_token");
// isInClient equivalent (LIFF-SDK.md §7): UA判定のみ。
const isInClient = /Line\\/\\d+\\.\\d+\\.\\d+ LIFF/.test(navigator.userAgent) ||
  (/Line\\/\\d+\\.\\d+\\.\\d+/.test(navigator.userAgent) && Boolean(accessToken));
// Own liffId from /liff-app/<liffId> (extra path segments ignored).
const liffId = decodeURIComponent(location.pathname.split("/")[2] || "");
const schemeUrl = "liff://app/" + encodeURIComponent(liffId) +
  "?feature_token=mock-carried-feature&foo=bar&baz=qux";
document.getElementById("liff-scheme-link").href = schemeUrl;
document.getElementById("liff-scheme-assign").onclick = () => {
  location.assign(schemeUrl);
};
document.getElementById("line-scheme-assign").onclick = () => {
  location.assign("line://square/createSquare?octid=mock-ref");
};
const statusEl = document.getElementById("status");
const profileEl = document.getElementById("profile");
const resultEl = document.getElementById("result");
statusEl.textContent = accessToken
  ? "in-client (access_tokenあり) features=" + (window._liff ? window._liff.features.join(",") : "no-bridge")
  : "external (access_tokenなし)";
document.getElementById("result").textContent =
  "isInClient=" + isInClient +
  " featureToken=" + (featureToken ? "あり" : "なし") +
  " ua=" + navigator.userAgent;
// Storage probe: real LIFF pages/SDK touch localStorage etc. at
// init. Inside a sandbox iframe without allow-same-origin (opaque
// origin) every access throws SecurityError and the page JS dies;
// the host overlay iframe carries allow-same-origin, so this must
// read "storage: ok" there.
try {
  localStorage.setItem("mock-liff-probe", "1");
  sessionStorage.setItem("mock-liff-probe", "1");
  document.cookie = "mock-liff-probe=1";
  const ok = localStorage.getItem("mock-liff-probe") === "1" &&
    sessionStorage.getItem("mock-liff-probe") === "1" &&
    document.cookie.includes("mock-liff-probe=1");
  document.getElementById("storage").textContent =
    ok ? "storage: ok" : "storage: mismatch";
} catch (e) {
  document.getElementById("storage").textContent =
    "storage: error " + e.name + ": " + e.message;
}
let seq = 0;
function bridgeCall(apiName, params) {
  return new Promise((resolve) => {
    if (!window._liff) { resolve({ error: "no-bridge" }); return; }
    const callbackId = "cb-" + (++seq);
    const onEvent = (e) => {
      if (e.detail && e.detail.callbackId === callbackId) {
        window.removeEventListener(apiName, onEvent);
        resolve(e.detail);
      }
    };
    window.addEventListener(apiName, onEvent);
    window._liff.postMessage(apiName, featureToken, callbackId, JSON.stringify(params || {}));
    setTimeout(() => resolve({ error: "timeout" }), 15000);
  });
}
async function getProfile() {
  const res = await fetch("/mock-api/v2/profile", {
    headers: { Authorization: "Bearer " + accessToken },
  });
  const data = await res.json();
  profileEl.textContent = "profile: " + (data.displayName || JSON.stringify(data));
  return data;
}
document.getElementById("btn-profile").onclick = () => void getProfile();
document.getElementById("btn-send").onclick = async () => {
  const res = await fetch("/mock-api/message/v3/share", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + accessToken,
      "content-type": "application/json",
    },
    body: JSON.stringify({ messages: [{ type: "text", text: "LIFFモック送信" }] }),
  });
  resultEl.textContent = "sendMessages status=" + res.status;
};
document.getElementById("btn-iap").onclick = async () => {
  const r = await bridgeCall("iap.createPayment", {});
  resultEl.textContent = "iap: " + JSON.stringify(r.error || r.data);
};
document.getElementById("btn-open").onclick = async () => {
  const r = await bridgeCall("openWindow", { url: "https://example.com/", external: true });
  resultEl.textContent = "openWindow: " + JSON.stringify(r.error || r.data);
};
document.getElementById("btn-close").onclick = async () => {
  const r = await bridgeCall("closeWindow", {});
  resultEl.textContent = "closeWindow: " + JSON.stringify(r.error || r.data);
};
if (accessToken) void getProfile();
</script>
</body></html>`;
