import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";

import { imageExtension, maxImageBytes, storeImage } from "@/lib/media";

const privateV4 = new BlockList();
for (const [address, prefix] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16],
  ["172.16.0.0", 12], ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24],
  ["192.168.0.0", 16], ["198.18.0.0", 15], ["198.51.100.0", 24], ["203.0.113.0", 24],
  ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) privateV4.addSubnet(address, prefix);

const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const specialV6 = new BlockList();
for (const [address, prefix] of [["2001::", 23], ["2001:db8::", 32], ["2002::", 16], ["3fff::", 20]] as const) {
  specialV6.addSubnet(address, prefix, "ipv6");
}

async function resolvePublicAddress(hostname: string, signal: AbortSignal) {
  const host = hostname.replace(/^\[|\]$/g, "");
  const family = isIP(host);
  const addresses = family ? [{ address: host, family }] : await new Promise<Awaited<ReturnType<typeof lookupAll>>>(
    (resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.throwIfAborted();
      signal.addEventListener("abort", abort, { once: true });
      lookupAll(host).then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
    },
  );
  if (!addresses.length || addresses.some(({ address, family }) => family === 4
    ? privateV4.check(address)
    : family !== 6 || !globalV6.check(address, "ipv6") || specialV6.check(address, "ipv6"))) {
    throw new Error("Artwork host has a non-public address.");
  }
  return addresses.find(({ family }) => family === 4) ?? addresses[0];
}

function lookupAll(host: string) {
  return lookup(host, { all: true });
}

const maxRedirects = 3;

export async function fetchRemoteImage(source: string): Promise<Buffer> {
  let url = new URL(source);
  const signal = AbortSignal.timeout(10_000);

  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    if (url.protocol !== "https:" || url.username || url.password || url.port) {
      throw new Error("Artwork requires an HTTPS URL on the default port.");
    }

    // Pin the exact validated address for the TCP connection while preserving host and TLS verification.
    const { address, family } = await resolvePublicAddress(url.hostname, signal);
    const response = await new Promise<import("node:http").IncomingMessage>((resolve, reject) => {
      const req = request(url, {
        agent: false, family, signal,
        lookup(_host, options, callback) {
          if (options.all) callback(null, [{ address, family }]);
          else callback(null, address, family);
        },
      }, resolve);
      req.on("error", reject);
      req.end();
    });

    if ([301, 302, 303, 307, 308].includes(response.statusCode ?? 0) && response.headers.location) {
      response.destroy();
      url = new URL(response.headers.location, url);
      continue;
    }

    if (response.statusCode !== 200 || Number(response.headers["content-length"]) > maxImageBytes) {
      response.destroy();
      throw new Error("Artwork response is unavailable or exceeds 8 MiB.");
    }

    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of response) {
      const bytes = Buffer.from(chunk);
      total += bytes.length;
      if (total > maxImageBytes) throw new Error("Artwork response exceeds 8 MiB.");
      chunks.push(bytes);
    }

    const image = Buffer.concat(chunks, total);
    if (!imageExtension(image)) throw new Error("Expected JPEG, PNG or WebP artwork.");
    return image;
  }
  throw new Error("Too many artwork redirects.");
}

export async function downloadImage(source: string): Promise<string> {
  const stored = await storeImage(await fetchRemoteImage(source));
  if (!stored) throw new Error("Artwork could not be stored.");
  return stored.path;
}
