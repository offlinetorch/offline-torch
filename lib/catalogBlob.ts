import { put, del, list } from "@vercel/blob";
import { getCatalogState, publishCatalogBlob } from "./catalogVersion";

// Blob tersedia bila ada token klasik (BLOB_READ_WRITE_TOKEN) ATAU store terhubung lewat OIDC (BLOB_STORE_ID,
// dibuat otomatis Vercel saat store dihubungkan ke project).
export const blobConfigured = () => !!(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID);

// File katalog di Blob, terbaru dulu (nama berkas memuat waktu unggah).
async function catalogBlobs(key: string, ext: "pdf" | "json") {
  const { blobs } = await list({ prefix: `catalog/${key}-` });
  return blobs.filter((b) => b.pathname.endsWith(`.${ext}`)).sort((a, b) => b.pathname.localeCompare(a.pathname));
}

export async function latestCatalogBlob(key: string, ext: "pdf" | "json" = "pdf") {
  return (await catalogBlobs(key, ext))[0];
}

// Unggah dengan nama berversi (CDN bisa cache permanen), catat di Neon, hapus yang lama (hemat kuota 1 GB).
// Neon mati TIDAK boleh menggagalkan publikasi: halaman publik mengambil berkas terbaru langsung dari Blob.
async function publish(key: string, by: string, ext: "pdf" | "json", body: string | Buffer, contentType: string) {
  const previous = await getCatalogState(key).then((s) => s.blob_url).catch(() => "");
  const blob = await put(`catalog/${key}-${Date.now()}.${ext}`, body, { access: "public", contentType, addRandomSuffix: false });
  try {
    const version = await publishCatalogBlob(key, by, blob.url);
    if (previous && previous !== blob.url) await del(previous).catch(() => {});
    return { version, url: blob.url };
  } catch (e) {
    console.warn(`catalog ${key}: Neon tidak tersedia, versi tidak dicatat —`, (e as Error).message);
    // Sisakan 3 berkas terbaru: alamat yang masih tercatat di Neon/cache jangan langsung putus.
    const old = (await catalogBlobs(key, ext).catch(() => [])).slice(3).map((b) => b.url);
    if (old.length) await del(old).catch(() => {});
    return { version: String(Date.now()), url: blob.url };
  }
}

// Data katalog (JSON).
export async function publishCatalogJson(key: string, by: string, json: string) {
  return publish(key, by, "json", json, "application/json");
}

// PDF katalog → jadi versi aktif.
export async function publishCatalogPdf(key: string, by: string, bytes: Buffer | Uint8Array) {
  return publish(key, by, "pdf", Buffer.from(bytes), "application/pdf");
}
