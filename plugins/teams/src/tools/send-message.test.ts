import { ToolError, type ToolHandlerContext } from '@opentabs-dev/plugin-sdk';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { ComposedMessage, OutgoingMessage, UploadedChatFile } from '../compose-message.js';

const mocks = vi.hoisted(() => ({
  chatApi: vi.fn<(endpoint: string, options?: unknown) => Promise<unknown>>(),
  composeMessage:
    vi.fn<
      (
        message: OutgoingMessage,
        context: ToolHandlerContext | undefined,
        onFileUploaded?: (file: UploadedChatFile) => void,
      ) => Promise<ComposedMessage>
    >(),
}));
vi.mock('../teams-api.js', () => ({ chatApi: mocks.chatApi }));
vi.mock('../compose-message.js', async importOriginal => ({
  ...(await importOriginal<typeof import('../compose-message.js')>()),
  composeMessage: mocks.composeMessage,
}));

const { sendMessage } = await import('./send-message.js');

const COMPOSED: ComposedMessage = {
  content: '<p>see attached</p>',
  properties: { files: '[]' },
  mentions: [],
  files: [{ name: '9.png', url: 'https://contoso-my.sharepoint.com/9.png', shared_with: 1 }],
};

const send = (context?: ToolHandlerContext) =>
  sendMessage.handle({ conversation_id: '19:chat', text: 'see attached', files: ['C:\\9.png'] }, context);

beforeEach(() => {
  mocks.chatApi.mockReset();
  mocks.composeMessage.mockReset();
});

describe('send_message', () => {
  test('posts the composed message once everything before it succeeded', async () => {
    mocks.composeMessage.mockResolvedValue(COMPOSED);
    mocks.chatApi.mockResolvedValue({ OriginalArrivalTime: 1795642642792 });

    const result = await send();

    expect(result.message_id).toBe('1795642642792');
    expect(mocks.chatApi).toHaveBeenCalledTimes(1);
  });

  test('posts nothing when an upload fails, and names the files already in OneDrive', async () => {
    mocks.composeMessage.mockImplementation(async (_message, _context, onFileUploaded) => {
      onFileUploaded?.({ name: '9.png', url: 'https://contoso-my.sharepoint.com/9.png' });
      throw ToolError.timeout('Teams request timed out: upload 10.png');
    });

    await expect(send()).rejects.toThrow(
      'Nothing was posted. Teams request timed out: upload 10.png This file is already in your OneDrive',
    );
    expect(mocks.chatApi).not.toHaveBeenCalled();
  });

  test('posts nothing once the platform has stopped waiting for the call', async () => {
    mocks.composeMessage.mockResolvedValue(COMPOSED);
    const controller = new AbortController();
    controller.abort(new Error('Script execution timed out after 25000ms with no progress.'));
    const context = { reportProgress: () => {}, signal: controller.signal } as ToolHandlerContext;

    await expect(send(context)).rejects.toThrow(/^Nothing was posted\. Script execution timed out/);
    expect(mocks.chatApi).not.toHaveBeenCalled();
  });

  test('says a post that timed out may have gone through, and is not to be retried blindly', async () => {
    mocks.composeMessage.mockResolvedValue(COMPOSED);
    mocks.chatApi.mockRejectedValue(ToolError.timeout('Teams request timed out: Teams Chat API POST'));

    const error = await send().catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ToolError);
    expect((error as ToolError).message).toMatch(
      /^The message may have posted:.*Read the chat before sending again\.$/,
    );
    expect((error as ToolError).retryable).toBe(false);
  });
});
