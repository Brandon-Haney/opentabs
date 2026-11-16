import type { RichResponse } from '../adf-protocol.js';
import type { AdfWindow, RichEvent } from '../adf-window.js';

/** A background window for tests, with every event it was sent. */
export interface ScriptedWindow {
  adfWindow: AdfWindow;
  /** Every event fired, partial and whole-page alike, in order. */
  events: RichEvent[];
  /** The events fired as whole-page posts. */
  pagePosts: RichEvent[];
}

/**
 * A window that answers each event, partial or whole-page, with the next of the responses
 * given, in order. An event beyond the responses given is an error, as is a download.
 */
export const scriptedWindow = (responses: RichResponse[]): ScriptedWindow => {
  const events: RichEvent[] = [];
  const pagePosts: RichEvent[] = [];
  const answer = (event: RichEvent): RichResponse => {
    events.push(event);
    const next = responses.shift();
    if (!next) throw new Error(`no response scripted for the event on ${event.source}`);
    return next;
  };
  const adfWindow: AdfWindow = {
    homeHtml: '',
    submit: async event => answer(event),
    submitPage: async event => {
      pagePosts.push(event);
      return answer(event);
    },
    download: async () => {
      throw new Error('no download scripted');
    },
  };
  return { adfWindow, events, pagePosts };
};
