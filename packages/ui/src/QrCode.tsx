import { encodeQr, qrSvgPath, QrTooLongError, type QrEncoding } from "./qr";

export interface QrCodeProps {
  /** Exact payload to encode (for example an otpauth:// URI). */
  value: string;
  /** Accessible name, e.g. "QR code to add <account> to your authenticator app". */
  ariaLabel?: string;
  className?: string;
  /**
   * Fallback text shown (role="note") when the payload cannot be encoded
   * at version 12 / ECC M. Callers should pair this with manual entry.
   */
  fallbackText?: string;
}

const QUIET_ZONE = 2;

/**
 * Inline-SVG QR code: dark modules on a white background rect spanning
 * the full viewBox (including the 2-module quiet zone), so scanners
 * read it on light or dark host backgrounds. `role="img"` with the
 * caller's `ariaLabel`; the payload itself is never exposed as text
 * here (callers keep manual entry separately). Width is 100% up to
 * 220px via `.ui-qrcode`.
 */
export function QrCode({
  value,
  ariaLabel = "QR code",
  className,
  fallbackText = "QR code unavailable — use manual entry instead.",
}: QrCodeProps) {
  let encoding: QrEncoding | null = null;
  try {
    encoding = encodeQr(value);
  } catch (error) {
    if (!(error instanceof QrTooLongError)) throw error;
  }
  if (!encoding) {
    return (
      <p role="note" className={className}>
        {fallbackText}
      </p>
    );
  }
  const viewSize = encoding.size + QUIET_ZONE * 2;
  return (
    <svg
      className={className ? `ui-qrcode ${className}` : "ui-qrcode"}
      viewBox={`0 0 ${viewSize} ${viewSize}`}
      role="img"
      aria-label={ariaLabel}
      shapeRendering="crispEdges"
    >
      <rect x={0} y={0} width={viewSize} height={viewSize} fill="#ffffff" />
      <path d={qrSvgPath(encoding.modules, QUIET_ZONE)} fill="#000000" />
    </svg>
  );
}
