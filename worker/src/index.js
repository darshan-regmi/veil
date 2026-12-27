const NOTION_API_VERSION = "2022-06-28";
const NOTION_QUERY_URL = (db) => `https://api.notion.com/v1/databases/${db}/query`;
const NOTION_PAGE_URL = (id) => `https://api.notion.com/v1/pages/${id}`;
const EXPO_PUSH_URL = "https://exp.host/--/api/v2/push/send";
const EXPO_RECEIPTS_URL = "https://exp.host/--/api/v2/push/getReceipts";
const FEED_MARKER_PATH = "config/poemFeed";

const bytesToBase64 = (bytes) => {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};

const pemToBuffer = (pem) => {
  const body = pem.replace(/-----BEGIN [A-Z ]*-----/, "").replace(/-----END [A-Z ]*-----/, "").replace(/\s+/g, "");
  const bin = atob(body);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
};

const base64UrlEncode = (input) => btoa(String(input)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

async function getOAuthToken(env) {
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  const now = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64UrlEncode(JSON.stringify({
    iss: sa.client_email,
    scope: "https://www.googleapis.com/auth/datastore",
    aud: "https://oauth2.googleapis.com/token",
    iat: now,
    exp: now + 3600,
  }));
  const signingInput = `${header}.${claim}`;
  const key = await crypto.subtle.importKey(
    "pkcs8",
    pemToBuffer(sa.private_key).buffer,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const signature = await crypto.subtle.sign({ name: "RSASSA-PKCS1-v1_5" }, key, new TextEncoder().encode(signingInput));
  const assertion = `${signingInput}.${bytesToBase64(new Uint8Array(signature))}`;
  const res = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  const data = await res.json();
  return data.access_token;
}

async function firestoreApi(env) {
  const sa = JSON.parse(env.FIREBASE_SERVICE_ACCOUNT);
  const token = await getOAuthToken(env);
  const base = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents`;
  const buildValue = (v) => {
    if (typeof v === "number") return { integerValue: String(v) };
    if (typeof v === "string") return { stringValue: v };
    if (v instanceof Date) return { timestampValue: v.toISOString() };
    throw new Error("unsupported Firestore value");
  };
  const pathOf = (p) => p.split("/").join("/");

  return {
    base,
    headers: { Authorization: `Bearer ${token}` },
    buildValue,
    pathOf,
    async getDoc(path) {
      const res = await fetch(`${base}/${pathOf(path)}`, { headers: { Authorization: `Bearer ${token}` } });
      if (res.status === 404) return null;
      if (!res.ok) throw new Error(`Firestore getDoc ${res.status}: ${await res.text()}`);
      return res.json();
    },
    async setDoc(path, data, merge = false) {
      const fields = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, buildValue(v)]));
      const url = `${base}/${pathOf(path)}?updateMask.fieldPaths=${Object.keys(fields).join("&updateMask.fieldPaths=")}`;
      const res = await fetch(url, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({ fields }),
      });
      if (!res.ok) throw new Error(`Firestore setDoc ${res.status}: ${await res.text()}`);
    },
    async listTokens() {
      const docs = [];
      let pageToken = "";
      for (;;) {
        const q = pageToken ? `?pageToken=${encodeURIComponent(pageToken)}` : "";
        const res = await fetch(`${base}/pushTokens${q}`, { headers: { Authorization: `Bearer ${token}` } });
        if (!res.ok) throw new Error(`Firestore listTokens ${res.status}: ${await res.text()}`);
        const data = await res.json();
        docs.push(...(data.documents ?? []));
        if (!data.nextPageToken) break;
        pageToken = data.nextPageToken;
      }
      return docs;
    },
    async deleteDoc(path) {
      const res = await fetch(`${base}/${pathOf(path)}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
      if (!res.ok && res.status !== 404) throw new Error(`Firestore deleteDoc ${res.status}: ${await res.text()}`);
    },
  };
}

function pick(collection) {
  if (!collection) return {};
  const first = (prop) => (collection[prop]?.title ?? collection[prop]?.rich_text)?.[0]?.text?.content;
  return {
    title: first("Title") ?? "",
    content: first("Content") ?? "",
    status: collection["Status"]?.status?.name ?? collection["Status"]?.select?.name ?? "",
    createdAt: collection["CreatedAt"]?.created_time ?? collection["CreatedAt"]?.date?.start ?? "",
  };
}

const parseCreatedAtMs = (poem) => {
  const t = Date.parse(poem.createdAt || poem.created_time || "");
  return Number.isFinite(t) ? t : 0;
};

function notificationText(poem) {
  const lines = (poem.content ?? "")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const preview = lines.slice(0, 2).join("  ");
  return {
    title: poem.title,
    body: preview ? `${preview}  Enjoy reading...` : "A new poem is waiting for you.  Enjoy reading...",
  };
}

async function fetchNotionPage(env, pageId) {
  const res = await fetch(NOTION_PAGE_URL(pageId), {
    headers: { Authorization: `Bearer ${env.NOTION_TOKEN}`, "Notion-Version": NOTION_API_VERSION },
  });
  if (!res.ok) return null;
  return res.json();
}

async function fetchPublishedPoems(env) {
  const all = [];
  let cursor;
  for (;;) {
    const res = await fetch(NOTION_QUERY_URL(env.NOTION_DATABASE_ID), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${env.NOTION_TOKEN}`,
        "Notion-Version": NOTION_API_VERSION,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        filter: { property: "Status", status: { equals: "Published" } },
        sorts: [{ property: "UpdatedAt", direction: "descending" }],
        start_cursor: cursor,
      }),
    });
    if (!res.ok) throw new Error(`Notion API ${res.status}: ${await res.text()}`);
    const data = await res.json();
    for (const page of data.results ?? []) {
      const parsed = pick(page.properties);
      if (parsed.status === "Published" && parsed.title) {
        all.push({ id: page.id, ...parsed, created_time: page.created_time });
      }
    }
    if (!data.has_more) break;
    cursor = data.next_cursor;
  }
  return all.sort((a, b) => a.created_time.localeCompare(b.created_time));
}

async function pruneRejectedTokens(db, tickets, tokenDocIds) {
  for (const ticket of tickets ?? []) {
    const message = ticket.message ?? "";
    if (/DeviceNotRegistered|InvalidCredentials|MessageRateExceeded/i.test(message)) {
      const token = ticket.details?.expoPushToken;
      const docId = token ? tokenDocIds[token] : null;
      if (docId) {
        await db.deleteDoc(`pushTokens/${docId}`).catch(() => {});
      }
    }
  }
}

async function checkReceipts(ticketIds2) {
  const res = await fetch(EXPO_RECEIPTS_URL, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ids: ticketIds2 }),
  });
  if (!res.ok) return;
  const { data: receipts } = await res.json();
  for (const [id, receipt] of Object.entries(receipts ?? {})) {
    if (receipt.status === "error") {
      console.warn(`[veil-worker] Push receipt error for ${id}: ${receipt.message}`);
    }
  }
}

async function sendPushMessages(db, messages, tokenDocIds) {
  for (let i = 0; i < messages.length; i += 100) {
    const chunk = messages.slice(i, i + 100);
    const res = await fetch(EXPO_PUSH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(chunk),
    });
    if (!res.ok) throw new Error(`Expo push API ${res.status}: ${await res.text()}`);
    const { data: tickets } = await res.json();
    const ticketIds2 = [];
    for (const ticket of tickets ?? []) {
      if (ticket.status === "error") {
        console.warn(`[veil-worker] Push ticket error for ${ticket.details?.expoPushToken}: ${ticket.message}`);
      } else {
        ticketIds2.push(ticket.id);
      }
    }
    await pruneRejectedTokens(db, tickets, tokenDocIds);
    if (ticketIds2.length > 0) await checkReceipts(ticketIds2);
  }
}

async function getMarkerValue(db) {
  const snap = await db.getDoc(FEED_MARKER_PATH);
  if (!snap) return null;
  const value = snap.fields?.latestCreatedAt;
  if (value?.integerValue !== undefined) return Number(value.integerValue);
  if (value?.stringValue !== undefined) return value.stringValue;
  return null;
}

async function run(env) {
  const db = await firestoreApi(env);
  const poems = await fetchPublishedPoems(env);
  const tokens = await db.listTokens();
  const marker = await getMarkerValue(db);
  console.log(`[veil-worker] State: ${poems.length} published poems, ${tokens.length} device tokens, marker=${JSON.stringify(marker)}`);

  const newestCreatedAtMs = poems.length > 0 ? Math.max(...poems.map(parseCreatedAtMs)) : 0;

  if (marker === null) {
    if (newestCreatedAtMs) await db.setDoc(FEED_MARKER_PATH, { latestCreatedAt: newestCreatedAtMs });
    console.log("[veil-worker] Initialized poem feed marker; skipping notification backfill");
    return;
  }

  const latestKnownMs =
    typeof marker === "number" ? marker : Date.parse(marker) || 0;
  let newPoems = poems.filter((p) => parseCreatedAtMs(p) > latestKnownMs);

  if (newPoems.length === 0) {
    console.log("[veil-worker] No new published poems");
    return;
  }

  if (newPoems.length > 20) newPoems = newPoems.slice(-20);

  const tokenDocIds = Object.fromEntries(tokens.map((t) => [t.name.split("/").pop(), t.fields?.token?.stringValue]).filter(([, tok]) => typeof tok === "string" && tok.length > 0));
  const tokenDocs = tokens.map((t) => t.fields?.token?.stringValue).filter((tok) => typeof tok === "string" && tok.length > 0);

  const messages = [];
  for (const poem of newPoems) {
    const { title, body } = notificationText(poem);
    for (const to of tokenDocs) {
      messages.push({
        to,
        sound: "default",
        title,
        body,
        data: { poemId: poem.id },
        channelId: "default",
        priority: "high",
      });
    }
  }

  if (messages.length > 0) {
    await sendPushMessages(db, messages, tokenDocIds);
  }
  await db.setDoc(FEED_MARKER_PATH, { latestCreatedAt: newestCreatedAtMs });
  console.log(`[veil-worker] Done: ${newPoems.length} poems, ${messages.length} messages`);
}

async function verifySignature(secret, body, signature) {
  const match = /^v1=(.+)$/.exec(signature ?? "");
  if (!match) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  const expected = Array.from(new Uint8Array(mac)).map((b) => b.toString(16).padStart(2, "0")).join("");
  const a = expected.toLowerCase();
  const b = match[1].toLowerCase();
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export default {
  async scheduled(event, env) {
    try {
      await run(env);
    } catch (err) {
      console.error(`[veil-worker] CRON FAILED: ${err.stack}`);
    }
  },
  async fetch(request, env, ctx) {
    try {
      const url = new URL(request.url);

      if (request.method === "GET") {
        const token = url.searchParams.get("verification_token");
        if (token && (!env.VERIFICATION_TOKEN || token === env.VERIFICATION_TOKEN)) {
          return new Response(token, { status: 200, headers: { "Content-Type": "text/plain" } });
        }
        return new Response("verification_token required", { status: 400 });
      }

      if (request.method === "POST") {
        const body = await request.text();
        if (env.NOTION_SIGNING_SECRET) {
          const sig = request.headers.get("X-Notion-Signature") ?? "";
          if (!(await verifySignature(env.NOTION_SIGNING_SECRET, body, sig))) {
            return new Response("invalid signature", { status: 403 });
          }
        }
        let event;
        try {
          event = JSON.parse(body);
        } catch {
          return new Response("bad json", { status: 400 });
        }
        console.log(`[veil-worker] webhook raw body (${body.length}B):`);
        console.log(body);

        if (
          !Array.isArray(event) &&
          (event?.type === "verification" ||
            event?.type === "endpoint_verification" ||
            typeof event?.verification_token === "string")
        ) {
          const tok = event?.verification_token ?? event?.data?.token ?? "";
          return new Response(tok, { status: 200, headers: { "Content-Type": "text/plain" } });
        }

        const events = Array.isArray(event) ? event : [event];
        for (const ev of events) {
          console.log(`[veil-worker] webhook event: ${ev?.type}`);
          if (ev?.type?.startsWith("page.")) {
            ctx.waitUntil(run(env).catch((err) => console.error(`[veil-worker] WEBHOOK FAILED: ${err.stack}`)));
          }
        }
        return new Response("ok", { status: 200 });
      }

      return new Response("method not allowed", { status: 405 });
    } catch (err) {
      console.error(`[veil-worker] REQUEST FAILED: ${err.stack}`);
      return new Response(`worker error: ${err.message}`, { status: 500 });
    }
  },
};