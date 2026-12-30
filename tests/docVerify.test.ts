import { beforeAll, describe, expect, it } from "vitest";
import { decodeVerify, encodeVerify, maskName, type VerifyDoc } from "@/lib/docVerify";

const doc: VerifyDoc = { id: "7", type: "quotation", number: "", date: "2026-12-30", customer: "Vi***", subtotal: 1588600, tax: 0, total: 1588600, items: [["Versa Backpack - Black", 10, 158860, 1588600]] };

describe("verifikasi dokumen lewat QR", () => {
  beforeAll(() => { process.env.AUTH_SECRET = "rahasia-tes"; });

  it("isi kembali persis", () => expect(decodeVerify(encodeVerify(doc))).toEqual(doc));

  it("menolak link yang diubah atau dibuat sendiri", () => {
    const [body, mac] = encodeVerify(doc).split(".");
    expect(decodeVerify(`${body.slice(0, -1)}${body.endsWith("A") ? "B" : "A"}.${mac}`)).toBeNull();
    expect(decodeVerify(body)).toBeNull();
    process.env.AUTH_SECRET = "kunci-lain";
    expect(decodeVerify(`${body}.${mac}`)).toBeNull();
    process.env.AUTH_SECRET = "rahasia-tes";
  });

  it("rincian dibuang bila terlalu panjang untuk QR", () => {
    const items = Array.from({ length: 200 }, (_, i) => [`Produk ${i} ${Math.random()}`, i, i * 997, i * 7919] as [string, number, number, number]);
    expect(decodeVerify(encodeVerify({ ...doc, items }))?.items).toBeNull();
  });

  it("menyamarkan nama", () => expect(maskName("Bayu Maulana")).toBe("Ba*** Ma***"));
});
