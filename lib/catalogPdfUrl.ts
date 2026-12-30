import { unstable_cache } from "next/cache";
import { getCatalogState } from "./catalogVersion";

// Di-cache 1 jam supaya kuota operasi list() Blob tidak habis selama Neon mati.
const latestPdf = unstable_cache(
  async (key: string) => {
    const { latestCatalogBlob } = await import("./catalogBlob");
    const latest = await latestCatalogBlob(key);
    // Kosong sengaja dilempar supaya tidak ikut di-cache.
    if (!latest) throw new Error("belum ada PDF di Blob");
    return latest.url;
  },
  ["catalog-latest-pdf"],
  { revalidate: 3600 }
);

// Alamat PDF katalog untuk halaman publik. Normalnya dari Neon; bila Neon mati, ambil PDF terbaru dari Blob,
// dan bila Blob pun belum berisi, buat langsung dari spreadsheet lewat route /pdf.
export async function catalogPdfUrl(key: "online" | "clearance"): Promise<string> {
  try {
    const state = await getCatalogState(key);
    // PDF sudah di Blob → langsung ke sana, tanpa function Vercel.
    return state.blob_url || `/${key}-catalog/pdf?v=${state.version}`;
  } catch (e) {
    console.warn("catalog pdf: Neon tidak tersedia, ambil dari Blob", (e as Error).message);
    return latestPdf(key).catch(() => `/${key}-catalog/pdf`);
  }
}
