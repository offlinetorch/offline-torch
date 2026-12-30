import type { Metadata } from "next";
import { decodeVerify } from "@/lib/docVerify";

// Halaman publik (tanpa login) yang dibuka dari QR quotation.
export const metadata: Metadata = { title: "Cek Keaslian Dokumen Torch", robots: { index: false, follow: false } };
export const dynamic = "force-dynamic";

const rupiah = (n: number) => "Rp" + Number(n || 0).toLocaleString("id-ID", { maximumFractionDigits: 2 });
const tanggal = (s: string) => {
  const d = new Date(s);
  return isNaN(d.getTime()) ? s : d.toLocaleDateString("id-ID", { day: "numeric", month: "long", year: "numeric", timeZone: "Asia/Jakarta" });
};

// Status terkini hanya bila database hidup; kalau mati, halaman tetap menampilkan isi asli dokumen.
async function isVoid(id: string): Promise<boolean> {
  try {
    const { sql } = await import("@/lib/neon");
    const rows = await sql`SELECT status FROM invoices WHERE id::text = ${id}`;
    return ["void", "deleted"].includes(String(rows[0]?.status || "").toLowerCase());
  } catch {
    return false;
  }
}

export default async function VerifikasiPage({ params }: { params: Promise<{ token: string }> }) {
  const doc = decodeVerify((await params).token);
  const batal = doc ? await isVoid(doc.id) : false;
  const label = doc?.type === "quotation" ? "Quotation" : "Invoice";

  return (
    <main className="min-h-screen bg-[#f1f5f9] px-4 py-8 text-[#1a1a2e]">
      <div className="mx-auto max-w-xl overflow-hidden rounded-2xl bg-[#ffffff] shadow-sm">
        {!doc ? (
          <div className="p-6 text-center">
            <h1 className="text-lg font-bold text-[#b91c1c]">Dokumen tidak dikenali</h1>
            <p className="mt-2 text-sm text-[#555555]">QR atau link ini tidak diterbitkan oleh Torch. Hubungi kami di 0899-2884-923.</p>
          </div>
        ) : (
          <>
            <header className={`${batal ? "bg-[#b91c1c]" : "bg-[#1a3a6b]"} p-5 text-[#ffffff]`}>
              <p className="text-xs opacity-80">PT. Mahanagari Nusantara</p>
              <h1 className="text-xl font-bold">{batal ? `${label} Tidak Berlaku` : `${label} Asli`}{doc.number && ` #${doc.number.replace(/^#+/, "")}`}</h1>
              <p className="mt-1 text-sm">{tanggal(doc.date)} · {doc.customer}</p>
              {doc.type === "quotation" && !batal && <p className="mt-2 inline-block rounded-full bg-[#fef3c7] px-3 py-1 text-xs font-bold text-[#92400e]">UNPAID</p>}
            </header>
            <div className="p-4">
              {doc.items ? (
                <table className="w-full text-sm">
                  <thead>
                    <tr className="text-left text-xs text-[#555555]">
                      <th className="py-2">Produk</th><th className="py-2 text-right">Qty</th><th className="py-2 text-right">Harga/pcs</th><th className="py-2 text-right">Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {doc.items.map(([name, qty, price, total], i) => (
                      <tr key={i} className="border-t border-[#e2e8f0]">
                        <td className="py-2 pr-2">{name}</td><td className="py-2 text-right">{qty}</td><td className="py-2 text-right">{rupiah(price)}</td><td className="py-2 text-right">{rupiah(total)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              ) : (
                <p className="text-sm text-[#555555]">Rincian barang terlalu banyak untuk disimpan di QR. Cocokkan total di bawah.</p>
              )}
              <dl className="mt-4 space-y-1 border-t border-[#cbd5e1] pt-3 text-sm">
                {doc.tax > 0 && (<>
                  <div className="flex justify-between"><dt>SubTotal</dt><dd>{rupiah(doc.subtotal)}</dd></div>
                  <div className="flex justify-between"><dt>PPN</dt><dd>{rupiah(doc.tax)}</dd></div>
                </>)}
                <div className="flex justify-between text-base font-bold"><dt>Total Pembayaran</dt><dd>{rupiah(doc.total)}</dd></div>
              </dl>
              <p className="mt-4 text-xs text-[#64748b]">Bandingkan dengan dokumen yang Anda terima. Jika berbeda, dokumen tersebut sudah diubah.</p>
            </div>
          </>
        )}
      </div>
    </main>
  );
}
