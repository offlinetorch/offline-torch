import { timed } from "@/lib/cpuStats";
import { NextRequest, NextResponse } from 'next/server';
import { sessionUser } from '@/lib/authz';
import { actorOf, getMaster, getVisibleInvoice } from '@/lib/invoices';
import { displayItems, paymentBreakdown } from '@/lib/invoiceTax';
import { dataUriToBuffer, fitBox, imageSize } from '@/lib/imageSize';
import { BANK_LINES } from '@/lib/invoiceBank';
import { qrOf } from '@/lib/labelPdf';
import { encodeVerify, maskName, VERIFY_BASE } from '@/lib/docVerify';
import jsPDF from 'jspdf';

// ── Colours ───────────────────────────────────────────────────────────────────
const NAVY      = '#1a3a6b';
const NAVY_MID  = '#2d5a9e';
const WHITE     = '#ffffff';
const TEXT_DARK = '#1a1a2e';
const TEXT_GRAY = '#555555';
const LIGHT_ROW = '#dce8f5';

function hexToRgb(hex: string) {
  const r = /^#?([a-f\d]{2})([a-f\d]{2})([a-f\d]{2})$/i.exec(hex)!;
  return { r: parseInt(r[1], 16), g: parseInt(r[2], 16), b: parseInt(r[3], 16) };
}
function setFill(doc: jsPDF, hex: string) {
  const { r, g, b } = hexToRgb(hex);
  doc.setFillColor(r, g, b);
}
function setTextCol(doc: jsPDF, hex: string) {
  const { r, g, b } = hexToRgb(hex);
  doc.setTextColor(r, g, b);
}
function setDrawCol(doc: jsPDF, hex: string) {
  const { r, g, b } = hexToRgb(hex);
  doc.setDrawColor(r, g, b);
}

function formatRupiah(val: number | string): string {
  const n = typeof val === 'string' ? parseInt(val.replace(/[^0-9]/g, '')) || 0 : Number(val) || 0;
  return 'Rp' + n.toLocaleString('id-ID');
}

function formatRupiahFull(val: number | string): string {
  const n = typeof val === 'string' ? parseFloat(val.replace(/[^0-9.]/g, '')) || 0 : Number(val) || 0;
  // Harga tanpa PPN bisa berdesimal (mis. 359.459,33); selain itu tetap ",00"
  return 'Rp' + n.toLocaleString('id-ID', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatDate(dateStr: string): string {
  if (!dateStr) return '';
  const months = ['Januari','Februari','Maret','April','Mei','Juni',
    'Juli','Agustus','September','Oktober','November','Desember'];
  const d = new Date(dateStr);
  if (isNaN(d.getTime())) return dateStr;
  return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
}

async function downloadImageAsBase64(url: string): Promise<string | null> {
  if (!url) return null;
  try {
    let fetchUrl = url.replace('ibb.co.com', 'ibb.co');

    const ibbMatch = fetchUrl.match(/(?:https?:\/\/)?(?:www\.)?ibb\.co\/([A-Za-z0-9]+)\/?$/);
    if (ibbMatch) {
      const code = ibbMatch[1];
      const candidates = [
        `https://i.ibb.co/${code}/image.png`,
        `https://i.ibb.co/${code}/image.jpg`,
        `https://i.ibb.co/${code}/header.png`,
        `https://i.ibb.co/${code}/header.jpg`,
      ];
      for (const candidate of candidates) {
        const img = await tryFetch(candidate);
        if (img) return img;
      }
      return null;
    }

    return await tryFetch(fetchUrl);
  } catch {
    return null;
  }
}

async function tryFetch(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': 'Mozilla/5.0' },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return null;
    const ct = res.headers.get('content-type') || '';
    if (!ct.startsWith('image/')) return null;
    const buf = await res.arrayBuffer();
    const b64 = Buffer.from(buf).toString('base64');
    return `data:${ct};base64,${b64}`;
  } catch {
    return null;
  }
}

function setFont(doc: jsPDF, style: 'normal' | 'bold' | 'italic' | 'bolditalic' = 'normal') {
  doc.setFont('times', style);
}

function parseBoolField(val: any): boolean {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'string') return val.toUpperCase() === 'TRUE';
  return false;
}

// QR cek keaslian (vektor) di tengah paling bawah halaman terakhir.
function drawVerifyQr(doc: jsPDF, url: string) {
  const { n, rects } = qrOf(url);
  // Kecil, tapi membesar bila isinya banyak supaya tetap terbaca dari kertas.
  const size = Math.min(30, Math.max(20, n * 0.34));
  const x = (210 - size) / 2;
  const y = 297 - 9 - size;
  const mod = size / n;
  doc.setFillColor(0, 0, 0);
  for (const r of rects) doc.rect(x + r.x * mod, y + r.y * mod, r.w * mod + 0.01, mod + 0.01, 'F');
  setTextCol(doc, TEXT_GRAY);
  setFont(doc, 'normal');
  doc.setFontSize(6.5);
  doc.text('Scan to verify authenticity', x + size / 2, y + size + 3.5, { align: 'center' });
}

// Watermark "UNPAID" kecil berulang di semua halaman (quotation belum dibayar).
function drawUnpaidWatermark(pdf: jsPDF) {
  const doc = pdf as any; // saveGraphicsState/setGState tidak ada di tipe bawaan jsPDF
  for (let page = 1; page <= doc.getNumberOfPages(); page++) {
    doc.setPage(page);
    doc.saveGraphicsState();
    doc.setGState(new doc.GState({ opacity: 0.13 }));
    doc.setTextColor(185, 28, 28);
    setFont(pdf, 'bold');
    doc.setFontSize(13);
    for (let row = 0, y = 14; y < 305; row++, y += 24) {
      for (let x = (row % 2) * 19 - 4; x < 210; x += 38) doc.text('UNPAID', x, y, { angle: 35 });
    }
    doc.restoreGraphicsState();
  }
}

async function handlePOST(request: NextRequest) {
  try {
    const { invoice_id } = await request.json();
    if (!invoice_id) return NextResponse.json({ error: 'invoice_id required' }, { status: 400 });

    // Data dari Neon; hanya dokumen yang boleh dilihat user (pembuatnya, atau pemegang izin approval).
    const user = await sessionUser(request);
    if (!user) return NextResponse.json({ error: 'Sesi tidak valid' }, { status: 401 });
    const found = await getVisibleInvoice(invoice_id, actorOf(user));
    if (!found) return NextResponse.json({ error: 'Invoice not found' }, { status: 404 });
    const invoice: any = found.invoice;

    if (invoice.status !== 'approved') {
      return NextResponse.json({ error: 'PDF hanya tersedia untuk invoice dengan status approved' }, { status: 403 });
    }

    const items: any[] = displayItems(found.invoice, found.items); // harga tanpa PPN bila PPN dicentang (dokumen baru)
    const master: any = await getMaster();

    const useSign = parseBoolField(invoice.use_signature);
    const hasPPN  = Number(invoice.tax_percent) > 0;

    const docType     = (invoice.doc_type || 'invoice').toLowerCase();
    const isQuotation = docType === 'quotation';

    const [headerImg, signImg] = await Promise.all([
      downloadImageAsBase64(master.header_image_url || ''),
      downloadImageAsBase64(master.signature_image_url || ''),
    ]);

    // ── PDF setup ─────────────────────────────────────────────────────────────
    const doc    = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4', compress: true });
    const W      = 210;
    const margin = 14;
    const cW     = W - margin * 2;
    let y        = 14;

    // ── HEADER ────────────────────────────────────────────────────────────────
    const logoW = 34;
    const logoH = 23;

    if (headerImg) {
      try {
        // Rasio asli logo dipertahankan supaya tidak gepeng saat diperbesar.
        const buf = dataUriToBuffer(headerImg);
        const dim = buf ? imageSize(buf) : null;
        const fit = dim ? fitBox(dim.width, dim.height, logoW, logoH) : { w: logoW, h: logoH };
        doc.addImage(headerImg, 'PNG', margin - 2, y - 1 + (logoH - fit.h) / 2, fit.w, fit.h);
      } catch {}
    } else {
      setFill(doc, '#e8eef8');
      setDrawCol(doc, NAVY_MID);
      doc.setLineWidth(0.3);
      doc.roundedRect(margin, y, logoW, logoH, 2, 2, 'FD');
      setTextCol(doc, NAVY);
      setFont(doc, 'bold');
      doc.setFontSize(7);
      doc.text('LOGO', margin + logoW / 2, y + logoH / 2 + 2, { align: 'center' });
    }

    const companyX    = margin + logoW - 5; // berkas logo punya tepi kosong, teks dirapatkan
    const companyMaxW = W - margin - companyX - 44;

    setTextCol(doc, NAVY);
    setFont(doc, 'bold');
    doc.setFontSize(11);
    doc.text(master.company_name || 'MAHA NAGARI NUSANTARA', companyX, y + 5);

    setTextCol(doc, TEXT_GRAY);
    setFont(doc, 'normal');
    doc.setFontSize(7.5);
    if (master.company_address) {
      const addrLines = doc.splitTextToSize(master.company_address, companyMaxW);
      doc.text(addrLines, companyX, y + 10);
    }
    if (master.company_phone) {
      doc.text(`Phone: ${master.company_phone}`, companyX, y + 15);
    }

    const docLabel = isQuotation ? 'Quotation' : 'Invoice';
    setTextCol(doc, NAVY);
    setFont(doc, 'bolditalic');
    doc.setFontSize(22);
    doc.text(docLabel, W - margin, y + 8, { align: 'right' });

    if (invoice.invoice_number) {
      setFont(doc, 'bold');
      doc.setFontSize(11);
      doc.text(`#${String(invoice.invoice_number).replace(/^#+/, '')}`, W - margin, y + 16, { align: 'right' });
    }

    y += logoH - 1;

    setDrawCol(doc, NAVY_MID);
    doc.setLineWidth(0.5);
    doc.line(margin, y, W - margin, y);
    y += 7;

    // ── KEPADA YTH ────────────────────────────────────────────────────────────
    setTextCol(doc, TEXT_DARK);
    setFont(doc, 'bold');
    doc.setFontSize(9);
    doc.text('Kepada Yth :', margin, y);
    y += 5;

    setTextCol(doc, TEXT_DARK);
    setFont(doc, 'bold');
    doc.setFontSize(9.5);
    doc.text(invoice.customer_name || '', margin, y);
    y += 5;

    if (invoice.customer_address) {
      setTextCol(doc, TEXT_GRAY);
      setFont(doc, 'normal');
      doc.setFontSize(8);
      const addrLines = doc.splitTextToSize(invoice.customer_address, cW * 0.65);
      doc.text(addrLines, margin, y);
      y += addrLines.length * 4.5;
    }

    y += 6;

    // ── ITEMS TABLE ───────────────────────────────────────────────────────────
    const qtyW  = 16;
    const hrgW  = 34;
    const totW  = 30;
    const deskW = cW - qtyW - hrgW - totW;

    const colX = {
      qty:  margin,
      desk: margin + qtyW,
      hrg:  margin + qtyW + deskW,
      tot:  margin + qtyW + deskW + hrgW,
    };

    const headH    = 9;
    const rowH     = 8;
    const tableTopY = y;

    // Header row
    setFill(doc, NAVY_MID);
    doc.rect(margin, y, cW, headH, 'F');

    setTextCol(doc, WHITE);
    setFont(doc, 'bold');
    doc.setFontSize(8.5);
    doc.text('Qty',           colX.qty  + qtyW  / 2, y + 6, { align: 'center' });
    doc.text('Nama Produk',   colX.desk + deskW  / 2, y + 6, { align: 'center' });
    doc.text('Harga Satuan',  colX.hrg  + hrgW  / 2, y + 6, { align: 'center' });
    doc.text('Total',         colX.tot  + totW  / 2, y + 6, { align: 'center' });

    y += headH;

    // Item rows
    items.forEach((item: any) => {
      setFill(doc, LIGHT_ROW);
      doc.rect(margin, y, cW, rowH, 'F');

      setTextCol(doc, NAVY);
      setFont(doc, 'bold');
      doc.setFontSize(8);

      doc.text(String(item.qty || 0), colX.qty + qtyW / 2, y + 5.2, { align: 'center' });

      const descLines = doc.splitTextToSize(item.product_name || '', deskW - 4);
      doc.text(descLines[0], colX.desk + 2, y + 5.2);

      doc.text(
        formatRupiahFull(item.unit_price),
        colX.hrg + hrgW - 2,
        y + 5.2,
        { align: 'right' }
      );

      const lineTotal = item.total_price || (Number(item.qty) * Number(item.unit_price));
      doc.text(
        formatRupiah(lineTotal),
        colX.tot + totW - 2,
        y + 5.2,
        { align: 'right' }
      );

      // Border hitam tipis per baris
      setDrawCol(doc, '#000000');
      doc.setLineWidth(0.15);
      doc.rect(margin, y, cW, rowH, 'S');

      // Garis vertikal pemisah kolom
      doc.line(colX.desk, y, colX.desk, y + rowH);
      doc.line(colX.hrg,  y, colX.hrg,  y + rowH);
      doc.line(colX.tot,  y, colX.tot,  y + rowH);

      y += rowH;
    });

    // Border luar keseluruhan tabel (header + semua baris) hitam
    setDrawCol(doc, '#000000');
    doc.setLineWidth(0.3);
    doc.rect(margin, tableTopY, cW, headH + (items.length * rowH), 'S');

    // Garis vertikal pada header
    doc.setLineWidth(0.15);
    doc.line(colX.desk, tableTopY, colX.desk, tableTopY + headH + (items.length * rowH));
    doc.line(colX.hrg,  tableTopY, colX.hrg,  tableTopY + headH + (items.length * rowH));
    doc.line(colX.tot,  tableTopY, colX.tot,  tableTopY + headH + (items.length * rowH));

    y += 3;

    // ── TOTALS ────────────────────────────────────────────────────────────────
    const totBlockW = 82;
    const totBlockX = W - margin - totBlockW;
    const totLblEnd = totBlockX + 44;
    const totValEnd = W - margin - 2;
    const tRowH = 7;

    // Baris SubTotal
    setFill(doc, LIGHT_ROW);
    doc.rect(totBlockX, y, totBlockW, tRowH, 'F');
    setTextCol(doc, NAVY);
    setFont(doc, 'bold');
    doc.setFontSize(8.5);
    doc.text('SubTotal', totLblEnd, y + 5, { align: 'right' });
    doc.text(formatRupiah(invoice.subtotal), totValEnd, y + 5, { align: 'right' });
    y += tRowH;

    // Pembayaran: PPN/PPh yang disetor customer sendiri dikurangkan dari total (lihat paymentBreakdown)
    const pay = paymentBreakdown(invoice);

    // Baris PPN
    if (hasPPN) {
      setFill(doc, '#f0f4fa');
      doc.rect(totBlockX, y, totBlockW, tRowH, 'F');
      setTextCol(doc, TEXT_GRAY);
      setFont(doc, 'normal');
      doc.setFontSize(8);
      doc.text(pay.ppnCut > 0 ? 'PPN (dibayar customer)' : 'PPN', totLblEnd, y + 5, { align: 'right' });
      doc.text((pay.ppnCut > 0 ? '- ' : '') + formatRupiah(invoice.tax_amount), totValEnd, y + 5, { align: 'right' });
      y += tRowH;
    }

    // Baris PPh 22 (dipotong dari total)
    const pph21 = Number(invoice.pph21_amount) || 0;
    if (pph21 > 0) {
      setFill(doc, '#f0f4fa');
      doc.rect(totBlockX, y, totBlockW, tRowH, 'F');
      setTextCol(doc, TEXT_GRAY);
      setFont(doc, 'normal');
      doc.setFontSize(8);
      doc.text(`PPh 22 (${String(Number(invoice.pph21_percent)).replace('.', ',')}%)${pay.pphCut > 0 ? ', dibayar customer' : ''}`, totLblEnd, y + 5, { align: 'right' });
      doc.text((pay.pphCut > 0 ? '- ' : '') + formatRupiah(pph21), totValEnd, y + 5, { align: 'right' });
      y += tRowH;
    }

    y += 2;

    // Total Pembayaran
    setFill(doc, NAVY_MID);
    doc.rect(margin, y, cW, tRowH + 2, 'F');
    setTextCol(doc, WHITE);
    setFont(doc, 'bold');
    doc.setFontSize(9);
    doc.text('Total Pembayaran', margin + cW * 0.35, y + 6, { align: 'center' });
    doc.text(formatRupiah(pay.net), W - margin - 2, y + 6, { align: 'right' });
    y += tRowH + 2 + 8;

    // ── TERBILANG ─────────────────────────────────────────────────────────────
    if (invoice.amount_in_words) {
      setTextCol(doc, TEXT_DARK);
      setFont(doc, 'bolditalic');
      doc.setFontSize(8.5);
      const terbilangText = `Terbilang: ${invoice.amount_in_words}`;
      const tLines = doc.splitTextToSize(terbilangText, cW);
      doc.text(tLines, margin, y);
      y += tLines.length * 5 + (invoice.show_bank ? 4 : 12);
    }

    // ── NO. REKENING ──────────────────────────────────────────────────────────
    if (invoice.show_bank) {
      setTextCol(doc, TEXT_DARK);
      doc.setFontSize(8.5);
      BANK_LINES.forEach((line, i) => {
        setFont(doc, i === 0 ? 'normal' : 'bold');
        doc.text(line, margin, y + i * 4.5);
      });
      y += BANK_LINES.length * 4.5 + 10;
    }

    // Blok tanda tangan (±45 mm) dipindah ke halaman baru bila tidak muat
    if (y + 45 > 290) { doc.addPage(); y = 20; }

    // ── SIGNATURE ─────────────────────────────────────────────────────────────
    const sigY   = y;
    const rightX = W - margin;

    const sigStoreName = invoice.signature_store || '';
    const sigPicName   = invoice.signature_pic || '';

    // Baris 1: "Mengetahui," dan "Bandung, tanggal" sejajar
    setTextCol(doc, TEXT_DARK);
    setFont(doc, 'bold');
    doc.setFontSize(8.5);
    doc.text('Mengetahui,', margin, sigY);
    doc.text(`Bandung, ${formatDate(invoice.invoice_date)}`, rightX, sigY, { align: 'right' });

    // Gambar tanda tangan — hanya jika useSign = true
    // Ukuran mengikuti rasio asli gambar (sebelumnya dipaksa 40×25 mm sehingga gepeng/mengecil); muat dalam kotak 60×30 mm.
    let imgH = 28;
    if (useSign && signImg) {
      try {
        const buf = dataUriToBuffer(signImg);
        const dim = buf ? imageSize(buf) : null;
        const fit = dim ? fitBox(dim.width, dim.height, 60, 30) : { w: 40, h: 25 };
        const format = signImg.includes('data:image/png') ? 'PNG' : 'JPEG';
        // Berkas cap punya tepi kosong lebar di kiri: digeser supaya capnya sejajar dengan "Mengetahui,".
        doc.addImage(signImg, format, margin - 12, sigY + 1, fit.w, fit.h, undefined, 'FAST');
        imgH = Math.max(24, fit.h + 4); // ruang untuk nama di bawah gambar
      } catch {
        // gagal load gambar, ruang tetap tersedia
      }
    }

    // Baris 2: nama kiri & nama toko kanan sejajar
    const namY = sigY + imgH;

    setTextCol(doc, TEXT_DARK);
    setFont(doc, 'bold');
    doc.setFontSize(8.5);
    doc.text('Achmad Odi Primandana', margin, namY);

    if (sigStoreName) {
      setFont(doc, 'bold');
      doc.setFontSize(8.5);
      setTextCol(doc, TEXT_DARK);
      doc.text(sigStoreName, rightX, namY, { align: 'right' });
    } else if (invoice.customer_name) {
      setFont(doc, 'bold');
      doc.setFontSize(8.5);
      setTextCol(doc, TEXT_DARK);
      doc.text(invoice.customer_name, rightX, namY, { align: 'right' });
    }

    // Baris 3: jabatan kiri & nama PIC kanan sejajar
    setFont(doc, 'normal');
    doc.setFontSize(8);
    setTextCol(doc, TEXT_DARK);
    doc.text('Area Supervisor', margin, namY + 5);

    if (sigPicName) {
      setFont(doc, 'normal');
      doc.setFontSize(8);
      setTextCol(doc, TEXT_DARK);
      doc.text(sigPicName, rightX, namY + 5, { align: 'right' });
    }

    if (isQuotation) {
      const pay = paymentBreakdown(invoice);
      const token = encodeVerify({
        id: String(invoice_id), type: docType, number: String(invoice.invoice_number || ''), date: String(invoice.invoice_date || ''),
        customer: maskName(invoice.customer_name),
        subtotal: Number(invoice.subtotal) || 0, tax: hasPPN ? Number(invoice.tax_amount) || 0 : 0, total: pay.net,
        items: items.map((i) => [i.product_name || '', Number(i.qty) || 0, Number(i.unit_price) || 0, Number(i.total_price) || Number(i.qty) * Number(i.unit_price)]),
      });
      drawVerifyQr(doc, VERIFY_BASE + token);
      drawUnpaidWatermark(doc);
    }

    // ── Output ────────────────────────────────────────────────────────────────
    const pdfBytes = doc.output('arraybuffer');
    const filename = isQuotation
      ? `Quotation_${invoice.customer_name || invoice_id}.pdf`
      : `Invoice_${invoice.invoice_number || invoice_id}.pdf`;

    return new NextResponse(Buffer.from(pdfBytes), {
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    });
  } catch (error) {
    console.error('Error generating invoice PDF:', error);
    return NextResponse.json(
      { error: 'Failed to generate PDF', details: error instanceof Error ? error.message : String(error) },
      { status: 500 }
    );
  }
}

export const POST = timed("POST /api/invoice/pdf", handlePOST);
