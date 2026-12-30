import { createHmac, timingSafeEqual } from "crypto";
import { deflateRawSync, inflateRawSync } from "zlib";

// Verifikasi dokumen lewat QR (hanya server). Ringkasan dokumen disimpan DI DALAM link dan ditandatangani
// dengan AUTH_SECRET: tetap bisa dicek walau database mati, dan isinya tidak bisa diubah atau dibuat sendiri.
export const VERIFY_BASE = "https://www.offlinetorch.my.id/verifikasi/";
const MAX_TOKEN = 800; // lebih panjang dari ini QR terlalu rapat untuk dipindai dari kertas

export interface VerifyDoc {
  id: string;
  type: string;
  number: string;
  date: string;
  customer: string; // sudah disamarkan
  subtotal: number;
  tax: number;
  total: number;
  items: [name: string, qty: number, price: number, total: number][] | null; // null = terlalu banyak untuk QR
}

export const maskName = (name: string) =>
  String(name || "").trim().split(/\s+/).map((w) => w.slice(0, 2) + "***").join(" ");

function sign(body: string): string {
  const secret = process.env.AUTH_SECRET || process.env.CRON_SECRET;
  if (!secret) throw new Error("AUTH_SECRET belum diatur");
  return createHmac("sha256", secret).update("verify:" + body).digest("base64url").slice(0, 22);
}

export function encodeVerify(d: VerifyDoc): string {
  const pack = (items: VerifyDoc["items"]) => {
    const body = deflateRawSync(JSON.stringify([d.id, d.type, d.number, d.date, d.customer, d.subtotal, d.tax, d.total, items])).toString("base64url");
    return `${body}.${sign(body)}`;
  };
  const full = pack(d.items);
  return full.length <= MAX_TOKEN ? full : pack(null);
}

export function decodeVerify(token: string): VerifyDoc | null {
  const [body, mac, rest] = String(token).split(".");
  if (!body || !mac || rest !== undefined) return null;
  const expected = Buffer.from(sign(body));
  const given = Buffer.from(mac);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  const [id, type, number, date, customer, subtotal, tax, total, items] = JSON.parse(inflateRawSync(Buffer.from(body, "base64url")).toString());
  return { id, type, number, date, customer, subtotal, tax, total, items };
}
