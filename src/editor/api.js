// Thin wrapper over the hub API. Always resolves; callers branch on { ok, status, data }.
async function request(method, url, body) {
  let response;
  try {
    response = await fetch(url, {
      method,
      credentials: "same-origin",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    return { ok: false, status: 0, data: { error: "Network error — check your connection and try again." } };
  }
  let data = {};
  try {
    data = await response.json();
  } catch {}
  return { ok: response.ok, status: response.status, data: data || {} };
}

const slidePath = (slideId) => `/api/slides/${encodeURIComponent(slideId)}`;

export const hubApi = {
  me: () => request("GET", "/api/auth/me"),
  slide: (slideId) => request("GET", slidePath(slideId)),
  versions: (slideId) => request("GET", `${slidePath(slideId)}/versions`),
  version: (slideId, version) => request("GET", `${slidePath(slideId)}/versions/${version}`),
  versionDownloadUrl: (slideId, version) => `${slidePath(slideId)}/versions/${version}?download=1`,
  save: (slideId, body) => request("POST", `${slidePath(slideId)}/versions`, body),
  restore: (slideId, version, body = {}) => request("POST", `${slidePath(slideId)}/versions/${version}/restore`, body),
};
