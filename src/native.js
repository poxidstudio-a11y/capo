/**
 * Jembatan fitur native (Capacitor). Di browser biasa, fungsi-fungsi ini jatuh ke perilaku web.
 */
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';

export const isNative = () => Capacitor.isNativePlatform();

/**
 * Simpan PDF. Di Android/iOS, doc.save() tidak berfungsi di dalam WebView,
 * jadi file ditulis ke cache lalu dibuka lewat lembar "Bagikan" (bisa simpan ke Drive, WA, dll).
 */
export async function savePdf(doc, fileName) {
  if (!isNative()) {
    doc.save(fileName);
    return;
  }
  const base64 = doc.output('datauristring').split(',')[1];
  const written = await Filesystem.writeFile({ path: fileName, data: base64, directory: Directory.Cache });
  // Lembar "Bagikan" membuat aplikasi ke latar belakang; kembalinya jangan dianggap "user kembali".
  ownActionUntil = Date.now() + 10 * 60 * 1000;
  try {
    await Share.share({ title: fileName, url: written.uri, dialogTitle: 'Simpan / bagikan laporan PDF' });
  } finally {
    ownActionUntil = Date.now() + 3000; // event resume bisa datang sesaat setelah share selesai
  }
}

let ownActionUntil = 0;

/**
 * Panggil cb(fromOwnAction) saat aplikasi kembali ke depan (native) atau tab terlihat lagi (web).
 * fromOwnAction = true bila aplikasi ke belakang karena aksinya sendiri (mis. lembar Bagikan PDF).
 */
export function onResume(cb) {
  const fire = () => cb(Date.now() < ownActionUntil);
  if (isNative()) {
    App.addListener('resume', fire);
  } else {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') fire();
    });
  }
}
