/**
 * 前端 Canvas 图片自动压缩（复刻 cc-web 体验）：
 * 超过 450KB 且为可压缩静态图片时自动缩放至最长边 ≤ 1920px 并压缩输出；
 * 若压缩后反而变大或浏览器不支持则回退原文件，绝不阻塞上传。
 */
const MAX_DIMENSION = 1920;
const MIN_COMPRESS_BYTES = 450 * 1024;
const COMPRESSIBLE_TYPES = new Set(["image/jpeg", "image/png", "image/webp"]);

export async function compressImageFile(file: File): Promise<File> {
  if (!COMPRESSIBLE_TYPES.has(file.type) || file.size < MIN_COMPRESS_BYTES) return file;
  try {
    const bitmap = await loadImageElement(file);
    const width = bitmap.naturalWidth || bitmap.width;
    const height = bitmap.naturalHeight || bitmap.height;
    if (!width || !height) return file;

    const scale = Math.min(1, MAX_DIMENSION / Math.max(width, height));
    const targetW = Math.max(1, Math.round(width * scale));
    const targetH = Math.max(1, Math.round(height * scale));

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext("2d");
    if (!ctx) return file;
    ctx.drawImage(bitmap, 0, 0, targetW, targetH);

    const outMime = file.type === "image/png" ? "image/webp" : "image/jpeg";
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, outMime, 0.84));
    if (!blob || blob.size >= file.size * 0.95) return file;

    const ext = outMime === "image/webp" ? ".webp" : ".jpg";
    const baseName = (file.name || "image").replace(/\.[^.]+$/, "");
    return new File([blob], `${baseName}${ext}`, { type: outMime, lastModified: Date.now() });
  } catch {
    return file;
  }
}

function loadImageElement(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = (err) => { URL.revokeObjectURL(url); reject(err); };
    img.src = url;
  });
}
