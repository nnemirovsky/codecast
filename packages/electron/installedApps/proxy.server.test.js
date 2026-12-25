// Run: node --test packages/electron/installedApps/proxy.server.test.js
//
// The exchange behind a Mac app's cookie (serverPages exchangeProxyCookies)
// against a local stand-in for an access proxy in each setting it can have:
// a cookie for the page host only, for the parent domain, no cookie at all, the
// headers wanted on every request (the strict setting), a cookie that expired,
// and the headers gone. The stand-in is a fetch that answers like the proxy
// would, over the page host's exact origin, and records what each request carried.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { PageError, createServerPages, SERVER_WORDS } = require("./serverPages");
const { sealAccess } = require("../accessHeaders");

const SERVER = "https://codecast.example.com";
const OTHER_SERVER = "https://second.example.com";
const PAGES = "https://pages.example.com";
const SLUG = "k3j2h4ab";
// Fake values, built at run time: no real token shape lives in the source.
const TOKEN = ["token", Buffer.from("service-0123456789").toString("hex")].join("-");
const COOKIE = ["cookie", Buffer.from("session-0123456789").toString("hex")].join("-");
const PAIRS = [{ name: "X-Proxy-Id", value: "abc.access" }, { name: "X-Proxy-Secret", value: TOKEN }];
const vault = { available: () => true, seal: (t) => `S:${t}`, open: (s) => s.slice(2) };
const PAGE = { base: PAGES, server: SERVER, own: false, proxy: true };
const INFO = { slug: SLUG, version: 7 };

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const cookieLine = (extra = "") => `CAS=${COOKIE}; Path=/; HttpOnly; Secure${extra}`;

/**
 * An access proxy in front of the page host. `mode`:
 *   host      lets the headers in and sets its cookie for the page host only
 *   parent    the same, with Domain=example.com (the backend's parent domain)
 *   none      lets the headers in and sets no cookie
 *   strict    wants the headers on every request: the cookie alone is refused
 *   notice    answers the cookie alone with a 200 page of its own, not the app's
 * Every request is recorded with its headers.
 */
function proxy({ mode = "host", cookie = cookieLine(), page = () => json(INFO) } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    const headers = new Headers(init.headers || {});
    calls.push({ url, headers, redirect: init.redirect });
    const lets = headers.get("x-proxy-secret") === TOKEN;
    const withCookie = headers.get("cookie") === `CAS=${COOKIE}`;
    if (!lets && withCookie && mode === "notice") return new Response("<html>please accept the terms</html>", { status: 200, headers: { "content-type": "text/html" } });
    if (!lets && !(withCookie && mode !== "strict")) return new Response("sign in", { status: 302, headers: { location: "https://login.example.com/sign-in" } });
    const res = page(url);
    if (lets && mode !== "none") res.headers.append("set-cookie", mode === "parent" ? cookieLine("; Domain=example.com") : cookie);
    return res;
  };
  return { fetchImpl, calls };
}

function settingsOf({ chosen = SERVER, access = { [SERVER]: PAIRS } } = {}) {
  const stored = (origin, pairs) => sealAccess({ origin, convex: null, headers: pairs, vault });
  const file = { customServer: chosen };
  const book = {};
  for (const [origin, pairs] of Object.entries(access)) {
    if (origin === chosen) file.customServerAccess = stored(origin, pairs);
    else book[origin] = { access: stored(origin, pairs) };
  }
  return { load: () => ({ ...file, servers: book }), set: (patch) => Object.assign(file, patch) };
}

const pagesOver = (p, settings = settingsOf(), server = SERVER) => createServerPages({ server, settings, vault, fetchImpl: p.fetchImpl });
const codeOf = async (promise) => {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof PageError, `a PageError, got ${err}`);
    return err.code;
  }
  return "none";
};
const ask = (pages, page = PAGE) => pages.cookies({ page, slug: SLUG, gate: { k: "key1" } });

test("a cookie for the page host only: handed over, with the headers on the first request and the cookie alone on the second", async () => {
  const p = proxy();
  const got = await ask(pagesOver(p));
  assert.deepEqual(got.cookies, [{ name: "CAS", value: COOKIE, path: "/", secure: true, httpOnly: true, sameSite: null, expires: null }]);
  assert.equal(got.host, "pages.example.com");
  assert.equal(p.calls.length, 2);
  assert.equal(p.calls[0].url, `${PAGES}/${SLUG}?app=1&k=key1`);
  assert.equal(p.calls[0].headers.get("x-proxy-secret"), TOKEN);
  assert.equal(p.calls[0].redirect, "manual", "no redirect is followed by the platform");
  // The second request gets the page with the cookie and none of the headers.
  assert.equal(p.calls[1].url, `${PAGES}/${SLUG}?app=1&k=key1`);
  assert.equal(p.calls[1].headers.get("cookie"), `CAS=${COOKIE}`);
  assert.equal(p.calls[1].headers.get("x-proxy-id"), null);
  assert.equal(p.calls[1].headers.get("x-proxy-secret"), null);
  // The answer holds no header value.
  assert.equal(JSON.stringify(got).includes(TOKEN), false);
});

test("a cookie for the parent domain also opens the backend: nothing is handed over and the words say why", async () => {
  const p = proxy({ mode: "parent" });
  assert.equal(await codeOf(ask(pagesOver(p))), "cookie-domain");
  assert.equal(p.calls.length, 1, "no second request, no cookie went anywhere");
  assert.match(SERVER_WORDS["cookie-domain"], /parent domain/);
  for (const domain of [".EXAMPLE.com", "Example.Com", "example.com."]) {
    const q = proxy({ cookie: cookieLine(`; Domain=${domain}`) });
    assert.equal(await codeOf(ask(pagesOver(q))), "cookie-domain", domain);
  }
});

test("the Domain of the backend's own Convex host counts too, and a Domain the page host is under but the backend is not does not", async () => {
  // The backend is reached at codecast.example.com and, when saved, at the Convex address.
  const settings = settingsOf();
  const sealed = sealAccess({ origin: SERVER, convex: "https://convex.corp.test", headers: PAIRS, vault });
  settings.set({ customServerAccess: sealed });
  const viaConvex = proxy({ cookie: cookieLine("; Domain=corp.test") });
  assert.equal(await codeOf(ask(pagesOver(viaConvex, settings), { ...PAGE, base: "https://pages.corp.test" })), "cookie-domain");
  const narrow = proxy({ cookie: cookieLine("; Domain=pages.example.com") });
  assert.equal((await ask(pagesOver(narrow))).cookies.length, 1, "the page host named by its own Domain is fine");
});

test("the page host a subdomain of the backend's: its host-only cookie is fine, the parent as Domain is refused", async () => {
  const sub = { base: "https://pages.codecast.example.com", server: SERVER, own: false, proxy: true };
  const host = proxy();
  assert.equal((await ask(pagesOver(host), sub)).cookies.length, 1);
  const parent = proxy({ cookie: cookieLine("; Domain=codecast.example.com") });
  assert.equal(await codeOf(ask(pagesOver(parent), sub)), "cookie-domain");
});

test("a proxy that sets no cookie cannot be used: the install says so", async () => {
  const p = proxy({ mode: "none" });
  assert.equal(await codeOf(ask(pagesOver(p))), "no-cookie");
  assert.equal(p.calls.length, 1);
  assert.match(SERVER_WORDS["no-cookie"], /sets no cookie/);
});

test("a proxy that answers the cookie alone with a page of its own is refused, not installed", async () => {
  const p = proxy({ mode: "notice" });
  assert.equal(await codeOf(ask(pagesOver(p))), "cookie-refused");
  assert.equal(p.calls.length, 2);
});

test("the strict setting, headers wanted on every request, is refused when the cookie alone does not get the page", async () => {
  const p = proxy({ mode: "strict" });
  assert.equal(await codeOf(ask(pagesOver(p))), "cookie-refused");
  assert.equal(p.calls.length, 2, "the second request is the cookie alone, and it carries no headers");
  assert.equal(p.calls[1].headers.get("x-proxy-secret"), null);
  assert.match(SERVER_WORDS["cookie-refused"], /Strict service token authentication/);
});

test("a proxy page that is no answer of the page host does not count: a sign-in page with a cookie is no pass", async () => {
  const interstitial = proxy({ page: () => new Response("<html>sign in</html>", { status: 200, headers: { "content-type": "text/html" } }) });
  assert.equal(await codeOf(ask(pagesOver(interstitial))), "proxy");
  const wrongPage = proxy({ page: () => json({ slug: "someone-else" }) });
  assert.equal(await codeOf(ask(pagesOver(wrongPage))), "proxy");
});

test("Codecast's own locked page counts as the page: the proxy let the request through", async () => {
  const p = proxy({ page: () => json({ error: "Locked" }, 403) });
  assert.equal((await ask(pagesOver(p))).cookies.length, 1);
});

test("a cookie that expired: asking again gets the new one, with its lifetime, and nothing of the old", async () => {
  let n = 0;
  const fetchImpl = async (url, init = {}) => {
    const headers = new Headers(init.headers || {});
    const res = json(INFO);
    if (headers.get("x-proxy-secret") === TOKEN) res.headers.append("set-cookie", `CAS=${COOKIE}-${++n}; Path=/; Max-Age=600`);
    return res;
  };
  const pages = createServerPages({ server: SERVER, settings: settingsOf(), vault, fetchImpl });
  const a = await ask(pages);
  const b = await ask(pages);
  assert.equal(a.cookies[0].value, `${COOKIE}-1`);
  assert.equal(b.cookies[0].value, `${COOKIE}-2`);
  assert.ok(b.cookies[0].expires > Date.now(), "the renewed cookie carries its lifetime");
});

test("a cookie renewed later with the parent domain is not handed over", async () => {
  const settings = settingsOf();
  const calls = { n: 0 };
  const fetchImpl = async (url, init = {}) => {
    const headers = new Headers(init.headers || {});
    if (headers.get("cookie")) return json(INFO);
    calls.n += 1;
    const res = json(INFO);
    res.headers.append("set-cookie", calls.n === 1 ? cookieLine() : cookieLine("; Domain=.example.com"));
    return res;
  };
  const pages = createServerPages({ server: SERVER, settings, vault, fetchImpl });
  assert.equal((await ask(pages)).cookies.length, 1);
  assert.equal(await codeOf(ask(pages)), "cookie-domain");
});

test("the headers removed: nothing is asked, and the words say so", async () => {
  const p = proxy();
  const settings = settingsOf();
  const pages = pagesOver(p, settings);
  settings.set({ customServerAccess: undefined });
  assert.equal(await codeOf(ask(pages)), "headers-gone");
  assert.equal(p.calls.length, 0);
});

test("a page address that is the backend's own origin with headers saved is refused again, even for an app installed before", async () => {
  const p = proxy();
  const own = { base: SERVER, server: SERVER, own: true, proxy: false };
  assert.equal(await codeOf(ask(pagesOver(p), own)), "own-origin-now");
  assert.equal(p.calls.length, 0);
});

test("the headers go to the page host's exact origin only, and a redirect to another origin is never followed", async () => {
  const seen = [];
  const fetchImpl = async (url, init = {}) => {
    seen.push({ url, headers: new Headers(init.headers || {}) });
    if (url.startsWith(PAGES)) return new Response("", { status: 302, headers: { location: "https://login.other.test/x", "set-cookie": cookieLine() } });
    return new Response("elsewhere", { status: 200 });
  };
  assert.equal(await codeOf(ask(createServerPages({ server: SERVER, settings: settingsOf(), vault, fetchImpl }))), "proxy");
  assert.equal(seen.length, 1, "nothing was sent after the redirect");
  assert.ok(seen.every((c) => c.url.startsWith(`${PAGES}/`)));
  // The same host on another port is another origin: the headers do not follow there either.
  const port = [];
  const viaPort = async (url, init = {}) => {
    port.push(url);
    return url.startsWith(`${PAGES}/`) ? new Response("", { status: 302, headers: { location: `${PAGES}:8443/x` } }) : new Response("other port", { status: 200 });
  };
  assert.equal(await codeOf(ask(createServerPages({ server: SERVER, settings: settingsOf(), vault, fetchImpl: viaPort }))), "proxy");
  assert.equal(port.length, 1);
});

test("a redirect inside the page host is followed, and the cookie of its hops is taken", async () => {
  let hop = 0;
  const fetchImpl = async (url, init = {}) => {
    const headers = new Headers(init.headers || {});
    if (headers.get("cookie")) return json(INFO);
    hop += 1;
    if (hop === 1) return new Response("", { status: 302, headers: { location: `${PAGES}/after`, "set-cookie": cookieLine() } });
    return json(INFO);
  };
  const got = await ask(createServerPages({ server: SERVER, settings: settingsOf(), vault, fetchImpl }));
  assert.equal(got.cookies.length, 1);
});

test("a proxy that cannot be reached is not a refusal", async () => {
  const pages = createServerPages({ server: SERVER, settings: settingsOf(), vault, fetchImpl: async () => { throw new TypeError("fetch failed"); } });
  assert.equal(await codeOf(ask(pages)), "unreachable");
});

test("switching servers never gives an app the other server's headers: its own server's are what is sent", async () => {
  const OTHER = [{ name: "X-Proxy-Secret", value: "other-token" }];
  // Chosen: the second server. The app belongs to the first, whose headers are parked in the book.
  const settings = settingsOf({ chosen: OTHER_SERVER, access: { [SERVER]: PAIRS, [OTHER_SERVER]: OTHER } });
  const p = proxy();
  const pages = createServerPages({ server: OTHER_SERVER, settings, vault, fetchImpl: p.fetchImpl });
  assert.equal((await ask(pages)).cookies.length, 1);
  assert.equal(p.calls[0].headers.get("x-proxy-secret"), TOKEN, "its own server's headers");
  assert.ok(p.calls.every((c) => c.headers.get("x-proxy-secret") !== "other-token"));
  // With its own headers gone, the chosen server's do not stand in.
  const gone = settingsOf({ chosen: OTHER_SERVER, access: { [OTHER_SERVER]: OTHER } });
  const q = proxy();
  assert.equal(await codeOf(ask(createServerPages({ server: OTHER_SERVER, settings: gone, vault, fetchImpl: q.fetchImpl }))), "headers-gone");
  assert.equal(q.calls.length, 0);
});

test("a gated page's keys ride the page host's request only, and the identity token never does", async () => {
  const p = proxy();
  await createServerPages({ server: SERVER, settings: settingsOf(), vault, fetchImpl: p.fetchImpl }).cookies({ page: PAGE, slug: SLUG, gate: { k: "key1", e: "ed", m: "mem", i: "identity-token", other: "x" } });
  assert.equal(p.calls[0].url, `${PAGES}/${SLUG}?app=1&k=key1&e=ed&m=mem`);
});
