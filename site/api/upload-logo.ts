import { put } from "@vercel/blob";

export const config = {
  api: {
    bodyParser: false,
  },
};

const MAX_BYTES = 2_000_000; // 2 MB
const ALLOWED = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

function bad(res: { status: (n: number) => { json: (b: unknown) => void } }, status: number, error: string) {
  res.status(status).json({ error });
}

/**
 * POST /api/upload-logo
 * multipart form: file (image), address (0x… token), optional symbol
 * Stores at token-logos/{addressLower} with no random suffix (stable URL path).
 */
export default async function handler(
  req: {
    method?: string;
    headers: { [k: string]: string | string[] | undefined };
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    on: any;
  },
  res: {
    status: (n: number) => { json: (b: unknown) => void; end: () => void };
    setHeader: (k: string, v: string) => void;
  },
) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.status(204).end();
    return;
  }
  if (req.method !== "POST") {
    bad(res, 405, "POST only");
    return;
  }

  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    bad(res, 503, "BLOB_READ_WRITE_TOKEN not configured");
    return;
  }

  try {
    const chunks: Buffer[] = [];
    await new Promise<void>((resolve, reject) => {
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => resolve());
      req.on("error", reject);
    });
    const raw = Buffer.concat(chunks);
    if (raw.length > MAX_BYTES + 64_000) {
      bad(res, 413, "image too large (max 2MB)");
      return;
    }

    const contentType = String(req.headers["content-type"] || "");
    const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
    if (!boundaryMatch) {
      bad(res, 400, "expected multipart/form-data");
      return;
    }
    const boundary = boundaryMatch[1] || boundaryMatch[2];
    const parts = parseMultipart(raw, boundary);

    const file = parts.find((p) => p.name === "file");
    const address = (parts.find((p) => p.name === "address")?.data.toString("utf8") || "").trim();
    const symbol = (parts.find((p) => p.name === "symbol")?.data.toString("utf8") || "").trim();

    if (!file || !file.data.length) {
      bad(res, 400, "file required");
      return;
    }
    if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
      bad(res, 400, "valid token address required");
      return;
    }
    if (file.data.length > MAX_BYTES) {
      bad(res, 413, "image too large (max 2MB)");
      return;
    }

    const mime = (file.contentType || "application/octet-stream").split(";")[0].trim().toLowerCase();
    if (!ALLOWED.has(mime)) {
      bad(res, 415, "png, jpeg, webp, or gif only");
      return;
    }

    const ext =
      mime === "image/png"
        ? "png"
        : mime === "image/webp"
          ? "webp"
          : mime === "image/gif"
            ? "gif"
            : "jpg";

    const addr = address.toLowerCase();
    const pathname = `token-logos/${addr}.${ext}`;

    const blob = await put(pathname, file.data, {
      access: "public",
      token: process.env.BLOB_READ_WRITE_TOKEN,
      contentType: mime,
      addRandomSuffix: false,
      allowOverwrite: true,
    });

    // sidecar metadata for board lookup by address
    await put(
      `token-logos/${addr}.json`,
      JSON.stringify({
        address: addr,
        symbol: symbol || null,
        url: blob.url,
        contentType: mime,
        updatedAt: Date.now(),
      }),
      {
        access: "public",
        token: process.env.BLOB_READ_WRITE_TOKEN,
        contentType: "application/json",
        addRandomSuffix: false,
        allowOverwrite: true,
      },
    );

    res.status(200).json({ url: blob.url, address: addr, pathname });
  } catch (e) {
    const msg = e instanceof Error ? e.message : "upload failed";
    bad(res, 500, msg.slice(0, 200));
  }
}

interface Part {
  name: string;
  filename?: string;
  contentType?: string;
  data: Buffer;
}

function parseMultipart(buf: Buffer, boundary: string): Part[] {
  const delim = Buffer.from(`--${boundary}`);
  const parts: Part[] = [];
  let start = buf.indexOf(delim);
  while (start !== -1) {
    const next = buf.indexOf(delim, start + delim.length);
    if (next === -1) break;
    let chunk = buf.subarray(start + delim.length, next);
    // strip leading CRLF
    if (chunk[0] === 0x0d && chunk[1] === 0x0a) chunk = chunk.subarray(2);
    // strip trailing CRLF
    if (chunk.length >= 2 && chunk[chunk.length - 2] === 0x0d && chunk[chunk.length - 1] === 0x0a) {
      chunk = chunk.subarray(0, chunk.length - 2);
    }
    const headerEnd = chunk.indexOf("\r\n\r\n");
    if (headerEnd === -1) {
      start = next;
      continue;
    }
    const header = chunk.subarray(0, headerEnd).toString("utf8");
    const data = chunk.subarray(headerEnd + 4);
    const nameMatch = /name="([^"]+)"/i.exec(header);
    if (!nameMatch) {
      start = next;
      continue;
    }
    const filenameMatch = /filename="([^"]*)"/i.exec(header);
    const typeMatch = /Content-Type:\s*([^\r\n]+)/i.exec(header);
    parts.push({
      name: nameMatch[1],
      filename: filenameMatch?.[1],
      contentType: typeMatch?.[1]?.trim(),
      data,
    });
    start = next;
  }
  return parts;
}
