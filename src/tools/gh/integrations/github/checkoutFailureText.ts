import { mirrorFailureMetadata } from './mirrorFailureMetadata.js';

const CHECKOUT_IO_CODES = new Set(['EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EISDIR', 'ENOSPC', 'EIO', 'EMFILE', 'ENFILE', 'EROFS', 'ENAMETOOLONG', 'EBUSY', 'EEXIST', 'ENOTEMPTY', 'ELOOP', 'EINVAL', 'EDQUOT', 'ESTALE', 'EFBIG']);

export function isCheckoutFilesystemFailure(error: unknown): boolean {
  const code = error && typeof error === 'object' ? Object.getOwnPropertyDescriptor(error, 'code')?.value : undefined;
  return typeof code === 'string' && CHECKOUT_IO_CODES.has(code);
}

/** Preserve ordinary failures, but never publish native filesystem paths. */
export function checkoutFailureText(error: unknown, otherwise: string): string {
  if (isCheckoutFilesystemFailure(error)) {
    console.error('[gitCheckout] Checkout IO failed', mirrorFailureMetadata(error, 'tree', 'TREE_WRITE'));
    return 'Git checkout operation failed';
  }
  return otherwise;
}
