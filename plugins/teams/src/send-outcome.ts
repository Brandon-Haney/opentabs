import { type ErrorCategory, ToolError } from '@opentabs-dev/plugin-sdk';
import type { UploadedChatFile } from './compose-message.js';
import { FRONT_DOOR_REQUEST_STAGE_SUFFIX } from './microsoft-upstream.js';

/**
 * The error a failed send reports, which says whether the message reached the
 * chat. A send that fails before posting, or whose post the chat service
 * answered with a refusal, posted nothing; a post that timed out or met a
 * failure after the request left may have posted, so the caller must read the
 * chat before sending again, and the error is never retryable.
 */

/** Categories in which the chat service answered the post and refused it. */
const REFUSED_CATEGORIES: ReadonlySet<ErrorCategory> = new Set(['validation', 'auth', 'not_found', 'rate_limit']);

const asToolError = (error: unknown): ToolError =>
  error instanceof ToolError ? error : ToolError.internal(error instanceof Error ? error.message : String(error));

/** Whether the service front door turned the post away before it reached the chat service. */
const refusedAtFrontDoor = (error: ToolError): boolean => {
  const label = error.details?.frontDoorLabel;
  return typeof label === 'string' && label.endsWith(FRONT_DOOR_REQUEST_STAGE_SUFFIX);
};

const uploadedNote = (uploaded: readonly UploadedChatFile[]): string => {
  if (uploaded.length === 0) return '';
  const names = uploaded.map(file => file.name).join(', ');
  return uploaded.length === 1
    ? ` This file is already in your OneDrive (Microsoft Teams Chat Files) but was not posted: ${names}.`
    : ` These files are already in your OneDrive (Microsoft Teams Chat Files) but were not posted: ${names}.`;
};

/**
 * Once a file is in OneDrive the call has done something, so an auth failure
 * after it is reported as internal: the platform reruns a call that failed on
 * auth by itself, which would upload the files again.
 */
const categoryAfterUploads = (error: ToolError, uploaded: readonly UploadedChatFile[]): ErrorCategory | undefined =>
  uploaded.length > 0 && error.category === 'auth' ? 'internal' : error.category;

/** A send that failed before it posted: nothing reached the chat. */
export const nothingPostedError = (error: unknown, uploaded: readonly UploadedChatFile[]): ToolError => {
  const cause = asToolError(error);
  return new ToolError(`Nothing was posted. ${cause.message}${uploadedNote(uploaded)}`, cause.code, {
    category: categoryAfterUploads(cause, uploaded),
    retryable: cause.retryable,
    retryAfterMs: cause.retryAfterMs,
    details: { ...cause.details, posted: false, uploadedFiles: uploaded.length },
  });
};

/** A send whose post failed: refused outright, or possibly delivered. */
export const postFailedError = (error: unknown, uploaded: readonly UploadedChatFile[]): ToolError => {
  const cause = asToolError(error);
  const refused = (cause.category !== undefined && REFUSED_CATEGORIES.has(cause.category)) || refusedAtFrontDoor(cause);
  if (refused) return nothingPostedError(cause, uploaded);
  return new ToolError(
    `The message may have posted: ${cause.message} Read the chat before sending again.`,
    cause.code,
    {
      category: categoryAfterUploads(cause, uploaded),
      retryable: false,
      details: { ...cause.details, posted: 'unknown', uploadedFiles: uploaded.length },
    },
  );
};
