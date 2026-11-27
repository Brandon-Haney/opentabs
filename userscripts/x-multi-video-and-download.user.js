// ==UserScript==
// @name         X — Multi-Video Playback + Media Downloader
// @namespace    https://x.com/
// @version      0.3.0
// @description  Lets multiple X (Twitter) videos play simultaneously across tabs, loops every video endlessly, and adds a download button next to every image and video in a post. Saved files are named after the post and carry its author, link and timestamps as embedded metadata.
// @match        https://x.com/*
// @match        https://twitter.com/*
// @run-at       document-start
// @grant        none
// ==/UserScript==

(() => {
  'use strict';

  // ---------------------------------------------------------------------------
  // Feature 1: Multi-video playback (same page + across tabs)
  // ---------------------------------------------------------------------------
  //
  // X enforces "one video plays at a time" by calling .pause() on other videos
  // when a new one starts — both within a single page (player coordinator) and
  // across tabs (BroadcastChannel signal).
  //
  // Strategy: distinguish a *user-initiated* pause on video A from a
  // *coordinator-initiated* pause on video A. We track which player container
  // the user most recently interacted with; if pause() is called on a video
  // whose container is NOT the one the user just touched, it's the coordinator
  // and we drop it.
  //
  // The hidden-tab case falls out naturally: if no interaction has happened
  // in this tab, lastInteractedContainer is null, so any pause on a video
  // container is treated as coordinator and blocked.

  const containerOf = el => {
    if (!el || !el.closest) return null;
    return (
      el.closest('[data-testid="videoComponent"]') ||
      el.closest('[data-testid="videoPlayer"]') ||
      el.closest('article') ||
      null
    );
  };

  let lastInteractedContainer = null;
  let lastInteractionAt = 0;
  ['pointerdown', 'keydown'].forEach(evName => {
    document.addEventListener(
      evName,
      ev => {
        const c = containerOf(ev.target);
        if (c) {
          lastInteractedContainer = c;
          lastInteractionAt = Date.now();
        }
      },
      true,
    );
  });

  const origPause = HTMLMediaElement.prototype.pause;
  HTMLMediaElement.prototype.pause = function patchedPause() {
    // Cross-tab block: this tab is hidden, so any pause is almost certainly
    // a coordinator signal from another tab.
    if (document.visibilityState === 'hidden') return undefined;

    const myContainer = containerOf(this);
    // If we know which container the user just touched and it's NOT this
    // video's container, treat the pause as coordinator and drop it.
    // 5 second window keeps recent context; older interactions don't gate.
    if (
      myContainer &&
      lastInteractedContainer &&
      lastInteractedContainer !== myContainer &&
      Date.now() - lastInteractionAt < 5000
    ) {
      return undefined;
    }
    return origPause.apply(this, arguments);
  };

  // Defense in depth: drop messages on BroadcastChannels whose name hints at
  // video coordination. (Exact channel name isn't published; heuristic.)
  const origPostMessage = BroadcastChannel.prototype.postMessage;
  BroadcastChannel.prototype.postMessage = function patchedPostMessage(msg) {
    if (typeof this.name === 'string' && /video|player|media|playback/i.test(this.name)) {
      return undefined;
    }
    return origPostMessage.call(this, msg);
  };

  // ---------------------------------------------------------------------------
  // Feature 2: Endless video looping
  // ---------------------------------------------------------------------------
  //
  // X loops only GIF-backed videos. Setting `loop` lets the browser restart
  // playback natively, so `ended` never fires and the player's end card never
  // appears. The player rewrites `loop` whenever it binds a source, so re-assert
  // it on the events that follow a bind, and keep an `ended` handler as a
  // fallback for the window in which the flag was cleared.

  const enforceLoop = videoEl => {
    if (videoEl.dataset.otXLoop === '1') return;
    videoEl.dataset.otXLoop = '1';
    videoEl.loop = true;
    ['loadedmetadata', 'play'].forEach(evName => {
      videoEl.addEventListener(evName, () => {
        videoEl.loop = true;
      });
    });
    videoEl.addEventListener('ended', () => {
      videoEl.loop = true;
      videoEl.currentTime = 0;
      const played = videoEl.play();
      if (played && typeof played.catch === 'function') played.catch(() => {});
    });
  };

  // ---------------------------------------------------------------------------
  // Feature 3: Download buttons for every image and video
  // ---------------------------------------------------------------------------
  //
  // Each saved file is named <handle>_<post date>_<post id>_<position>.<ext>
  // and carries a record of the post it came from: the author's name, handle
  // and user ID, the post URL and text, when it was posted, and when it was
  // saved.

  const BEARER =
    'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';

  // GraphQL operation hashes rotate with every X bundle release, so we
  // discover them dynamically. Three sources, in order of preference:
  //   1. Sniff from outgoing fetch/XHR traffic (works for anything the page
  //      has already loaded after this script was installed).
  //   2. Walk the webpack module registry and grep for `queryId`/`operationName`
  //      pairs (works the moment the page bundle has loaded, no traffic
  //      required — same approach as the OpenTabs X plugin).
  const opHashes = Object.create(null);

  const recordOpFromUrl = url => {
    if (typeof url !== 'string') return;
    const m = url.match(/\/i\/api\/graphql\/([^/]+)\/(\w+)/);
    if (m) opHashes[m[2]] = m[1];
  };

  const origFetch = window.fetch;
  window.fetch = function patchedFetch(input) {
    const url = typeof input === 'string' ? input : input?.url;
    recordOpFromUrl(url);
    return origFetch.apply(this, arguments);
  };

  const origXhrOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function patchedXhrOpen(_method, url) {
    recordOpFromUrl(url);
    return origXhrOpen.apply(this, arguments);
  };

  let extractedFromWebpack = false;
  const extractOpsFromWebpack = () => {
    if (extractedFromWebpack) return;
    const chunks = window.webpackChunk_twitter_responsive_web;
    if (!Array.isArray(chunks)) return;
    const opRegex = /queryId\s*:\s*["']([^"']+)["']\s*,\s*operationName\s*:\s*["']([^"']+)["']/g;
    for (const chunk of chunks) {
      const modules = chunk?.[1];
      if (!modules || typeof modules !== 'object') continue;
      for (const mod of Object.values(modules)) {
        try {
          const src = mod.toString();
          for (const m of src.matchAll(opRegex)) {
            const queryId = m[1];
            const opName = m[2];
            if (opName && queryId) opHashes[opName] = queryId;
          }
        } catch {
          /* skip unparseable modules */
        }
      }
    }
    extractedFromWebpack = true;
  };

  const getCookie = name => {
    const m = document.cookie.match(new RegExp(`(?:^|; )${name}=([^;]*)`));
    return m ? decodeURIComponent(m[1]) : null;
  };

  // Minimal feature set required by TweetResultByRestId. Mirrors the values
  // sent by the X web client.
  const FEATURES = {
    rweb_video_screen_enabled: false,
    profile_label_improvements_pcf_label_in_post_enabled: true,
    responsive_web_profile_redirect_enabled: false,
    rweb_tipjar_consumption_enabled: false,
    verified_phone_label_enabled: false,
    creator_subscriptions_tweet_preview_api_enabled: true,
    responsive_web_graphql_timeline_navigation_enabled: true,
    responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
    premium_content_api_read_enabled: false,
    communities_web_enable_tweet_community_results_fetch: true,
    c9s_tweet_anatomy_moderator_badge_enabled: true,
    responsive_web_grok_analyze_button_fetch_trends_enabled: false,
    responsive_web_grok_analyze_post_followups_enabled: true,
    responsive_web_jetfuel_frame: true,
    responsive_web_grok_share_attachment_enabled: true,
    responsive_web_grok_annotations_enabled: true,
    articles_preview_enabled: true,
    responsive_web_edit_tweet_api_enabled: true,
    graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
    view_counts_everywhere_api_enabled: true,
    longform_notetweets_consumption_enabled: true,
    responsive_web_twitter_article_tweet_consumption_enabled: true,
    tweet_awards_web_tipping_enabled: false,
    content_disclosure_indicator_enabled: true,
    content_disclosure_ai_generated_indicator_enabled: true,
    responsive_web_grok_show_grok_translated_post: true,
    responsive_web_grok_analysis_button_from_backend: true,
    post_ctas_fetch_enabled: true,
    freedom_of_speech_not_reach_fetch_enabled: true,
    standardized_nudges_misinfo: true,
    tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
    longform_notetweets_rich_text_read_enabled: true,
    longform_notetweets_inline_media_enabled: false,
    responsive_web_grok_image_annotation_enabled: true,
    responsive_web_grok_imagine_annotation_enabled: true,
    responsive_web_grok_community_note_auto_translation_is_enabled: false,
    responsive_web_enhance_cards_enabled: false,
  };

  const fetchTweet = async tweetId => {
    let hash = opHashes.TweetResultByRestId;
    if (!hash) {
      extractOpsFromWebpack();
      hash = opHashes.TweetResultByRestId;
    }
    if (!hash) {
      throw new Error('Could not locate TweetResultByRestId hash in webpack chunks or page traffic.');
    }
    const ct0 = getCookie('ct0');
    if (!ct0) throw new Error('Not logged in to X.');

    const variables = {
      tweetId,
      withCommunity: false,
      includePromotedContent: false,
      withVoice: false,
    };
    const url =
      `https://x.com/i/api/graphql/${hash}/TweetResultByRestId` +
      `?variables=${encodeURIComponent(JSON.stringify(variables))}` +
      `&features=${encodeURIComponent(JSON.stringify(FEATURES))}`;

    const r = await origFetch(url, {
      headers: {
        authorization: `Bearer ${BEARER}`,
        'x-csrf-token': ct0,
        'x-twitter-auth-type': 'OAuth2Session',
        'x-twitter-active-user': 'yes',
        'x-twitter-client-language': 'en',
      },
      credentials: 'include',
    });
    if (!r.ok) throw new Error(`X API ${r.status}`);
    const data = await r.json();
    const tweet = unwrapTweet(data?.data?.tweetResult?.result);
    if (!tweet) throw new Error(`Post ${tweetId} is unavailable`);
    return tweet;
  };

  // The buttons on a multi-image post share one lookup per post.
  const tweetLookups = new Map();
  const loadTweet = tweetId => {
    let lookup = tweetLookups.get(tweetId);
    if (!lookup) {
      lookup = fetchTweet(tweetId);
      tweetLookups.set(tweetId, lookup);
      lookup.catch(() => tweetLookups.delete(tweetId));
    }
    return lookup;
  };

  // -- Post records ---------------------------------------------------------
  // A record describes one saved file: who posted it, where, and when. It
  // names the file and fills the metadata embedded in it.

  const unwrapTweet = result => (result?.__typename === 'TweetWithVisibilityResults' ? result.tweet : result);

  // Media shown inside a post belongs either to the post or to the post it
  // quotes, so lookups search both, the outer post first.
  const mediaOwners = tweet => [tweet, unwrapTweet(tweet?.quoted_status_result?.result)].filter(Boolean);

  const ownerMedia = owner => owner.legacy?.extended_entities?.media ?? [];

  const findMedia = (tweet, matches) => {
    for (const owner of mediaOwners(tweet)) {
      const media = ownerMedia(owner);
      const index = media.findIndex(matches);
      if (index !== -1) return { owner, item: media[index], index, count: media.length };
    }
    return null;
  };

  const isPlayable = item => item.type === 'video' || item.type === 'animated_gif';

  // The post's videos, or its quoted post's when the post itself has none.
  const playableMedia = tweet => {
    for (const owner of mediaOwners(tweet)) {
      const media = ownerMedia(owner);
      const playable = media
        .map((item, index) => ({ owner, item, index, count: media.length }))
        .filter(entry => isPlayable(entry.item));
      if (playable.length > 0) return playable;
    }
    return [];
  };

  // The URL path without its file extension, which identifies a media file
  // regardless of the size and format query the page requested it with.
  const mediaPath = url => {
    try {
      return new URL(url).pathname.replace(/\.\w+$/, '');
    } catch {
      return null;
    }
  };

  const decodeEntities = text => text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');

  // The post text with t.co links expanded and the trailing media link removed.
  const postText = owner => {
    const note = owner.note_tweet?.note_tweet_results?.result;
    let text = note?.text ?? owner.legacy?.full_text ?? '';
    for (const link of note?.entity_set?.urls ?? owner.legacy?.entities?.urls ?? []) {
      if (link.url && link.expanded_url) text = text.replaceAll(link.url, link.expanded_url);
    }
    for (const item of ownerMedia(owner)) {
      if (item.url) text = text.replaceAll(item.url, '');
    }
    return decodeEntities(text).trim();
  };

  // Post IDs are snowflakes whose high bits count milliseconds since X's epoch.
  const X_EPOCH_MS = 1288834974657n;
  const postedAtFromId = postId => new Date(Number((BigInt(postId) >> 22n) + X_EPOCH_MS));

  const makeRecord = ({
    handle,
    name = null,
    authorId = null,
    postId,
    postedAt = null,
    text = '',
    mediaUrl,
    mediaIndex = null,
    mediaCount = null,
  }) => ({
    handle,
    name,
    authorId,
    postId,
    postUrl: `https://x.com/${handle ?? 'i/web'}/status/${postId}`,
    postedAt: postedAt ?? postedAtFromId(postId),
    savedAt: new Date(),
    text,
    mediaUrl,
    mediaIndex,
    mediaCount,
  });

  const recordFromMatch = ({ owner, index, count }, mediaUrl) => {
    const user = owner.core?.user_results?.result;
    const createdAt = Date.parse(owner.legacy?.created_at ?? '');
    return makeRecord({
      handle: user?.core?.screen_name ?? user?.legacy?.screen_name ?? null,
      name: user?.core?.name ?? user?.legacy?.name ?? null,
      authorId: user?.rest_id ?? null,
      postId: owner.rest_id ?? owner.legacy?.id_str,
      postedAt: Number.isNaN(createdAt) ? null : new Date(createdAt),
      text: postText(owner),
      mediaUrl,
      mediaIndex: index + 1,
      mediaCount: count,
    });
  };

  // Built from the page alone, for when the post lookup fails.
  const recordFromStatus = (status, mediaUrl) =>
    makeRecord({
      handle: status.handle,
      postId: status.postId,
      mediaUrl,
      mediaIndex: status.photoIndex,
    });

  const pad2 = value => String(value).padStart(2, '0');

  // ISO 8601 in this machine's time zone, with its UTC offset. Windows shows
  // the clock time of an XMP date and ignores its zone, so a UTC time would
  // display hours off.
  const isoLocal = date => {
    const offsetMinutes = -date.getTimezoneOffset();
    const sign = offsetMinutes < 0 ? '-' : '+';
    const offset = Math.abs(offsetMinutes);
    const day = `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
    const time = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
    return `${day}T${time}${sign}${pad2(Math.floor(offset / 60))}:${pad2(offset % 60)}`;
  };

  const truncate = (text, limit) => {
    const chars = Array.from(text);
    if (chars.length <= limit) return text;
    if (limit <= 0) return '';
    return `${chars
      .slice(0, limit - 1)
      .join('')
      .trimEnd()}…`;
  };

  const recordCreator = record => {
    if (!record.handle) return record.name ?? 'Unknown account';
    return record.name && record.name !== record.handle ? `${record.name} (@${record.handle})` : `@${record.handle}`;
  };

  const TITLE_MAX_CHARS = 100;
  const recordTitle = record => {
    const firstLine = record.text
      .split('\n')
      .map(line => line.trim())
      .find(Boolean);
    return firstLine ? truncate(firstLine, TITLE_MAX_CHARS) : `Post by ${recordCreator(record)}`;
  };

  // One "Label: value" line per fact, readable in a file's Comments field.
  const recordSummary = record => {
    const authorId = record.authorId ? `, user ID ${record.authorId}` : '';
    const total = record.mediaCount ? ` of ${record.mediaCount}` : '';
    const position = record.mediaIndex ? ` ${record.mediaIndex}${total}` : '';
    return [
      `Post: ${record.postUrl}`,
      `Author: ${recordCreator(record)}${authorId}`,
      `Posted: ${isoLocal(record.postedAt)}`,
      `Saved: ${isoLocal(record.savedAt)}`,
      `Media${position}: ${record.mediaUrl}`,
    ].join('\n');
  };

  // Sorting these names groups files by account, then orders them by post
  // date (local time, as X shows it) and post ID.
  const recordFilename = (record, ext) => {
    const date = isoLocal(record.postedAt).slice(0, 10);
    const parts = [record.handle ?? 'unknown', date, record.postId];
    if (record.mediaIndex) parts.push(record.mediaIndex);
    return `${parts.join('_')}.${ext}`;
  };

  // -- Embedded metadata ----------------------------------------------------
  // JPEG and PNG files carry the record as XMP, which photo tools and Windows
  // Explorer read; PNG also gets the standard PNG text keywords. MP4 files get
  // iTunes-style tags. Other formats (WebP) are saved unchanged.

  const latin1 = text => Uint8Array.from(text, ch => ch.charCodeAt(0));
  const utf8 = text => new TextEncoder().encode(text);
  const viewOf = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const fourcc = (bytes, at) => String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);

  const concatBytes = parts => {
    const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  };

  const uint32 = value => {
    const bytes = new Uint8Array(4);
    viewOf(bytes).setUint32(0, value);
    return bytes;
  };

  // XMP ------------------------------------------------------------------

  const isXmlChar = ch => {
    const code = ch.codePointAt(0);
    if (code < 0x20) return code === 0x09 || code === 0x0a || code === 0x0d;
    return !(code >= 0xd800 && code <= 0xdfff) && code !== 0xfffe && code !== 0xffff;
  };

  const xmlText = text =>
    Array.from(text)
      .filter(isXmlChar)
      .join('')
      .replaceAll('&', '&amp;')
      .replaceAll('<', '&lt;')
      .replaceAll('>', '&gt;');

  const XMP_BOM = String.fromCharCode(0xfeff);

  const xmpPacket = (record, descriptionLimit) => {
    const alt = text => `<rdf:Alt><rdf:li xml:lang="x-default">${xmlText(text)}</rdf:li></rdf:Alt>`;
    const description = truncate(record.text, descriptionLimit);
    const postedAt = isoLocal(record.postedAt);
    return [
      `<?xpacket begin="${XMP_BOM}" id="W5M0MpCehiHzreSzNTczkc9d"?>`,
      '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
      '<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
      '<rdf:Description rdf:about=""',
      ' xmlns:dc="http://purl.org/dc/elements/1.1/"',
      ' xmlns:xmp="http://ns.adobe.com/xap/1.0/"',
      ' xmlns:photoshop="http://ns.adobe.com/photoshop/1.0/"',
      ' xmlns:exif="http://ns.adobe.com/exif/1.0/">',
      `<dc:title>${alt(recordTitle(record))}</dc:title>`,
      `<dc:creator><rdf:Seq><rdf:li>${xmlText(recordCreator(record))}</rdf:li></rdf:Seq></dc:creator>`,
      description ? `<dc:description>${alt(description)}</dc:description>` : '',
      `<dc:source>${xmlText(record.postUrl)}</dc:source>`,
      `<xmp:CreateDate>${postedAt}</xmp:CreateDate>`,
      `<photoshop:DateCreated>${postedAt}</photoshop:DateCreated>`,
      `<exif:DateTimeOriginal>${postedAt}</exif:DateTimeOriginal>`,
      `<xmp:MetadataDate>${isoLocal(record.savedAt)}</xmp:MetadataDate>`,
      `<exif:UserComment>${alt(recordSummary(record))}</exif:UserComment>`,
      '</rdf:Description>',
      '</rdf:RDF>',
      '</x:xmpmeta>',
      '<?xpacket end="w"?>',
    ]
      .filter(Boolean)
      .join('\n');
  };

  // JPEG -----------------------------------------------------------------

  const XMP_JPEG_SIGNATURE = concatBytes([latin1('http://ns.adobe.com/xap/1.0/'), Uint8Array.of(0)]);
  const JPEG_APP1 = 0xe1;
  // A segment's 16-bit length field counts its own two bytes.
  const MAX_JPEG_SEGMENT_LENGTH = 0xffff;

  // A long-form post can outgrow one JPEG segment, so the description is
  // shortened until the packet fits.
  const xmpJpegSegment = record => {
    for (let limit = Array.from(record.text).length; ; limit = Math.floor(limit / 2)) {
      const payload = concatBytes([XMP_JPEG_SIGNATURE, utf8(xmpPacket(record, limit))]);
      const length = payload.length + 2;
      if (length <= MAX_JPEG_SEGMENT_LENGTH) {
        return concatBytes([Uint8Array.of(0xff, JPEG_APP1, length >> 8, length & 0xff), payload]);
      }
      if (limit === 0) throw new Error('XMP packet does not fit in a JPEG segment');
    }
  };

  const isXmpJpegSegment = segment =>
    segment[1] === JPEG_APP1 && XMP_JPEG_SIGNATURE.every((byte, i) => segment[4 + i] === byte);

  // The XMP segment goes after the leading APPn segments (JFIF, EXIF, ICC) and
  // replaces any XMP segment already among them.
  const embedInJpeg = (bytes, record) => {
    const kept = [];
    let at = 2;
    while (at + 4 <= bytes.length && bytes[at] === 0xff && bytes[at + 1] >= 0xe0 && bytes[at + 1] <= 0xef) {
      const end = at + 2 + ((bytes[at + 2] << 8) | bytes[at + 3]);
      if (end > bytes.length) throw new Error('Malformed JPEG segment');
      const segment = bytes.subarray(at, end);
      if (!isXmpJpegSegment(segment)) kept.push(segment);
      at = end;
    }
    return [bytes.subarray(0, 2), ...kept, xmpJpegSegment(record), bytes.subarray(at)];
  };

  // PNG ------------------------------------------------------------------

  const PNG_SIGNATURE = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a);
  const PNG_TEXT_CHUNK_TYPES = new Set(['tEXt', 'zTXt', 'iTXt']);
  const PNG_MAX_KEYWORD_BYTES = 79;

  const CRC32_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
    return table;
  })();

  const crc32 = bytes => {
    let c = 0xffffffff;
    for (const byte of bytes) c = CRC32_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };

  const pngChunk = (type, data) => {
    const typed = concatBytes([latin1(type), data]);
    return concatBytes([uint32(data.length), typed, uint32(crc32(typed))]);
  };

  // iTXt layout: keyword, NUL, compression flag and method (0 = uncompressed),
  // empty language tag, NUL, empty translated keyword, NUL, then UTF-8 text.
  const pngTextChunk = (keyword, text) =>
    pngChunk('iTXt', concatBytes([latin1(keyword), Uint8Array.of(0, 0, 0, 0, 0), utf8(text)]));

  const pngKeyword = data => {
    const nul = data.indexOf(0);
    const end = Math.min(nul === -1 ? data.length : nul, PNG_MAX_KEYWORD_BYTES);
    return String.fromCharCode(...data.subarray(0, end));
  };

  const pngTextEntries = record =>
    [
      ['XML:com.adobe.xmp', xmpPacket(record, Number.POSITIVE_INFINITY)],
      ['Title', recordTitle(record)],
      ['Author', recordCreator(record)],
      ['Description', record.text],
      ['Creation Time', record.postedAt.toUTCString()],
      ['Comment', recordSummary(record)],
    ].filter(([, text]) => text);

  // Text chunks go right after IHDR and replace earlier chunks with the same
  // keywords.
  const embedInPng = (bytes, record) => {
    const view = viewOf(bytes);
    const chunks = [];
    for (let at = PNG_SIGNATURE.length; at < bytes.length; ) {
      if (at + 12 > bytes.length) throw new Error('Truncated PNG chunk');
      const end = at + 12 + view.getUint32(at);
      if (end > bytes.length) throw new Error('Malformed PNG chunk');
      chunks.push({ type: fourcc(bytes, at + 4), data: bytes.subarray(at + 8, end - 4), raw: bytes.subarray(at, end) });
      at = end;
    }
    const [header, ...rest] = chunks;
    if (header?.type !== 'IHDR') throw new Error('PNG does not start with IHDR');
    const entries = pngTextEntries(record);
    const keywords = new Set(entries.map(([keyword]) => keyword));
    const kept = rest.filter(chunk => !(PNG_TEXT_CHUNK_TYPES.has(chunk.type) && keywords.has(pngKeyword(chunk.data))));
    return [
      bytes.subarray(0, PNG_SIGNATURE.length),
      header.raw,
      ...entries.map(([keyword, text]) => pngTextChunk(keyword, text)),
      ...kept.map(chunk => chunk.raw),
    ];
  };

  // MP4 ------------------------------------------------------------------

  const readBoxes = (bytes, start, end) => {
    const view = viewOf(bytes);
    const boxes = [];
    for (let at = start; at < end; ) {
      if (end - at < 8) throw new Error('Truncated MP4 box header');
      let size = view.getUint32(at);
      let headerSize = 8;
      if (size === 1) {
        size = Number(view.getBigUint64(at + 8));
        headerSize = 16;
      } else if (size === 0) {
        size = end - at;
      }
      if (size < headerSize || at + size > end) throw new Error('Malformed MP4 box');
      boxes.push({ type: fourcc(bytes, at + 4), start: at, body: at + headerSize, end: at + size });
      at += size;
    }
    return boxes;
  };

  const childBoxes = (bytes, box) => readBoxes(bytes, box.body, box.end);
  const boxBytes = (bytes, box) => bytes.subarray(box.start, box.end);

  // The children of every box reached by following `path` down from `boxes`.
  const descend = (bytes, boxes, path) =>
    path.reduce((level, type) => level.filter(box => box.type === type).flatMap(box => childBoxes(bytes, box)), boxes);

  const mp4Box = (type, ...payload) => {
    const body = concatBytes(payload);
    return concatBytes([uint32(body.length + 8), latin1(type), body]);
  };

  const COPYRIGHT_SIGN = String.fromCharCode(0xa9);
  const ITUNES_UTF8_DATA_TYPE = 1;
  const FULL_BOX_VERSION_AND_FLAGS = new Uint8Array(4);

  // hdlr declaring an iTunes item list: version and flags, pre_defined, the
  // 'mdir' handler type, 12 reserved bytes beginning 'appl', an empty name.
  const ITUNES_META_HANDLER = mp4Box('hdlr', new Uint8Array(8), latin1('mdirappl'), new Uint8Array(9));

  const ilstItem = (key, text) => mp4Box(key, mp4Box('data', uint32(ITUNES_UTF8_DATA_TYPE), uint32(0), utf8(text)));

  const ilstEntries = record =>
    [
      [`${COPYRIGHT_SIGN}nam`, recordTitle(record)],
      [`${COPYRIGHT_SIGN}ART`, recordCreator(record)],
      [`${COPYRIGHT_SIGN}day`, isoLocal(record.postedAt)],
      ['desc', record.text],
      [`${COPYRIGHT_SIGN}cmt`, recordSummary(record)],
    ].filter(([, text]) => text);

  // The items of an existing iTunes item list, so tags such as the encoder
  // name survive. ISO files make meta a full box; QuickTime files make it a
  // plain container.
  const existingIlstItems = (bytes, meta) => {
    const firstChild = fourcc(bytes, meta.body + 8) === 'hdlr' ? meta.body + 4 : meta.body;
    const children = readBoxes(bytes, firstChild, meta.end);
    const handler = children.find(box => box.type === 'hdlr');
    if (!handler || fourcc(bytes, handler.body + 8) !== 'mdir') return [];
    return children.filter(box => box.type === 'ilst').flatMap(ilst => childBoxes(bytes, ilst));
  };

  const buildUdta = (bytes, udta, record) => {
    const entries = ilstEntries(record);
    const ownKeys = new Set(entries.map(([key]) => key));
    const kept = [];
    const inherited = [];
    for (const child of udta ? childBoxes(bytes, udta) : []) {
      if (child.type === 'meta') {
        inherited.push(...existingIlstItems(bytes, child).filter(item => !ownKeys.has(item.type)));
      } else {
        kept.push(child);
      }
    }
    const ilst = mp4Box(
      'ilst',
      ...inherited.map(item => boxBytes(bytes, item)),
      ...entries.map(([key, text]) => ilstItem(key, text)),
    );
    return mp4Box(
      'udta',
      ...kept.map(child => boxBytes(bytes, child)),
      mp4Box('meta', FULL_BOX_VERSION_AND_FLAGS, ITUNES_META_HANDLER, ilst),
    );
  };

  // Absolute file offsets that move when moov changes size: sample chunk
  // offsets (stco, co64) and explicit fragment base offsets (tfhd). Offsets
  // relative to a fragment move with it and need no change.
  const chunkOffsetFields = moovBytes => {
    const view = viewOf(moovBytes);
    const stblChildren = descend(moovBytes, readBoxes(moovBytes, 8, moovBytes.length), [
      'trak',
      'mdia',
      'minf',
      'stbl',
    ]);
    return stblChildren
      .filter(box => box.type === 'stco' || box.type === 'co64')
      .flatMap(table => {
        const wide = table.type === 'co64';
        const width = wide ? 8 : 4;
        const count = view.getUint32(table.body + 4);
        const first = table.body + 8;
        if (first + count * width > table.end) throw new Error(`Malformed ${table.type}`);
        return Array.from({ length: count }, (_, i) => ({ view, at: first + i * width, wide }));
      });
  };

  const TFHD_BASE_DATA_OFFSET_PRESENT = 0x000001;
  const fragmentOffsetFields = (bytes, topLevel) => {
    const view = viewOf(bytes);
    return descend(bytes, topLevel, ['moof', 'traf'])
      .filter(box => box.type === 'tfhd' && (view.getUint32(box.body) & TFHD_BASE_DATA_OFFSET_PRESENT) !== 0)
      .map(tfhd => ({ view, at: tfhd.body + 8, wide: true }));
  };

  const readOffset = ({ view, at, wide }) => (wide ? Number(view.getBigUint64(at)) : view.getUint32(at));

  // Every new value is computed before any is written, so a file this cannot
  // rewrite is left untouched.
  const shiftOffsets = (fields, from, delta) => {
    const updates = fields
      .map(field => ({ field, value: readOffset(field) }))
      .filter(({ value }) => value >= from)
      .map(({ field, value }) => ({ field, value: value + delta }));
    if (updates.some(({ field, value }) => !field.wide && value > 0xffffffff)) {
      throw new Error('Shifted chunk offset no longer fits in stco');
    }
    for (const { field, value } of updates) {
      if (field.wide) field.view.setBigUint64(field.at, BigInt(value));
      else field.view.setUint32(field.at, value);
    }
  };

  const embedInMp4 = (bytes, record) => {
    const topLevel = readBoxes(bytes, 0, bytes.length);
    const moov = topLevel.find(box => box.type === 'moov');
    if (!moov) throw new Error('MP4 has no moov box');
    const children = childBoxes(bytes, moov);
    const udta = buildUdta(
      bytes,
      children.find(box => box.type === 'udta'),
      record,
    );
    const newMoov = mp4Box(
      'moov',
      ...children.filter(box => box.type !== 'udta').map(box => boxBytes(bytes, box)),
      udta,
    );
    const fields = [...chunkOffsetFields(newMoov), ...fragmentOffsetFields(bytes, topLevel)];
    shiftOffsets(fields, moov.end, newMoov.length - (moov.end - moov.start));
    return [bytes.subarray(0, moov.start), newMoov, bytes.subarray(moov.end)];
  };

  // Returns the file as Blob parts with the record embedded, or null for a
  // format without a writer. Throws on a file it cannot parse.
  const embedMetadata = (bytes, record) => {
    if (bytes[0] === 0xff && bytes[1] === 0xd8) return embedInJpeg(bytes, record);
    if (PNG_SIGNATURE.every((byte, i) => bytes[i] === byte)) return embedInPng(bytes, record);
    if (fourcc(bytes, 4) === 'ftyp') return embedInMp4(bytes, record);
    return null;
  };

  // -- Download -------------------------------------------------------------

  const pickBestMp4 = variants =>
    (variants || [])
      .filter(v => v.content_type === 'video/mp4' && v.url)
      .sort((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0]?.url ?? '';

  const fetchBytes = async (url, onProgress) => {
    const r = await origFetch(url, { credentials: 'omit' });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const type = r.headers.get('content-type') ?? '';
    const reader = r.body?.getReader();
    // Fallback for environments without streaming response bodies.
    if (!reader) return { bytes: new Uint8Array(await r.arrayBuffer()), type };
    const total = Number(r.headers.get('content-length')) || 0;
    const chunks = [];
    let received = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      received += value.length;
      if (onProgress) onProgress(total ? received / total : null, received, total);
    }
    return { bytes: concatBytes(chunks), type };
  };

  // Metadata is best effort: a file the writers cannot parse is saved as is.
  const withMetadata = (bytes, record) => {
    if (!record) return [bytes];
    try {
      return embedMetadata(bytes, record) ?? [bytes];
    } catch (err) {
      console.warn('[x-downloader] saving without embedded metadata', err);
      return [bytes];
    }
  };

  const saveBlob = (parts, type, filename) => {
    const blobUrl = URL.createObjectURL(new Blob(parts, { type }));
    const a = document.createElement('a');
    a.href = blobUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);
  };

  // Cross-origin downloads with the `download` attribute are unreliable; the
  // browser may navigate instead of saving. Fetch as a stream first so the
  // download originates from a same-origin blob: URL, and surface progress
  // to the caller along the way.
  const saveMedia = async ({ url, filename, record }, onProgress) => {
    try {
      const { bytes, type } = await fetchBytes(url, onProgress);
      saveBlob(withMetadata(bytes, record), type, filename);
    } catch (err) {
      console.warn('[x-downloader] blob download failed, opening in new tab', err);
      window.open(url, '_blank', 'noopener');
    }
  };

  // The original upload of a pbs.twimg.com image. A path extension
  // (/media/ID.jpg) names the original format, so it moves into the query.
  const originalImageUrl = src => {
    try {
      const u = new URL(src);
      if (u.hostname === 'pbs.twimg.com') {
        const withExtension = u.pathname.match(/^(.+)\.(\w+)$/);
        if (withExtension) {
          u.pathname = withExtension[1];
          u.searchParams.set('format', withExtension[2]);
        }
        u.searchParams.set('name', 'orig');
        return u.toString();
      }
    } catch {
      /* not a parseable URL — return as-is */
    }
    return src;
  };

  const STATUS_PATH = /^\/(\w+)\/status\/(\d+)(?:\/photo\/(\d+))?/;

  const statusFromPath = pathname => {
    const m = pathname.match(STATUS_PATH);
    return m ? { handle: m[1], postId: m[2], photoIndex: m[3] ? Number(m[3]) : null } : null;
  };

  const statusFromLink = link => (link ? statusFromPath(new URL(link.href).pathname) : null);

  // The post an article shows. Its first status link is the post's own
  // timestamp link.
  const statusFromArticle = article => {
    for (const link of article?.querySelectorAll('a[href*="/status/"]') ?? []) {
      const status = statusFromLink(link);
      if (status) return { ...status, photoIndex: null };
    }
    return null;
  };

  // Timeline images sit inside a /<handle>/status/<id>/photo/<n> link; the
  // photo viewer shows the post in the page URL instead.
  const imageStatus = img => {
    const fromLink = statusFromLink(img.closest('a[href*="/status/"]'));
    if (fromLink) return fromLink;
    const fromArticle = statusFromArticle(img.closest('article'));
    if (fromArticle) return fromArticle;
    const fromPage = statusFromPath(location.pathname);
    return fromPage ? { ...fromPage, photoIndex: null } : null;
  };

  const imageTarget = (url, record) => {
    const ext = new URL(url).searchParams.get('format') ?? 'jpg';
    const fileStem = mediaPath(url)?.split('/').pop() || `x-media-${Date.now()}`;
    return { url, record, filename: record ? recordFilename(record, ext) : `${fileStem}.${ext}` };
  };

  // Names an image from the post lookup, falling back to what the page shows
  // when the lookup fails or the image is not among the post's media.
  const resolveImage = async img => {
    const src = img.currentSrc || img.src;
    const path = mediaPath(src);
    const status = imageStatus(img);
    if (status && path) {
      try {
        const match = findMedia(await loadTweet(status.postId), item => mediaPath(item.media_url_https) === path);
        if (match) {
          const url = originalImageUrl(match.item.media_url_https);
          return imageTarget(url, recordFromMatch(match, url));
        }
      } catch (err) {
        console.warn('[x-downloader] post lookup failed; naming the image from the page', err);
      }
    }
    const url = originalImageUrl(src);
    return imageTarget(url, status ? recordFromStatus(status, url) : null);
  };

  // The clicked video is matched to the post's media by its poster image.
  // When no poster matches, every video in the post is saved.
  const resolveVideos = async (videoEl, article) => {
    const status = statusFromArticle(article);
    if (!status) throw new Error('Could not find tweet ID');
    const tweet = await loadTweet(status.postId);
    const poster = mediaPath(videoEl.poster);
    const shown = poster
      ? findMedia(tweet, item => isPlayable(item) && mediaPath(item.media_url_https) === poster)
      : null;
    const targets = (shown ? [shown] : playableMedia(tweet)).flatMap(entry => {
      const url = pickBestMp4(entry.item.video_info?.variants);
      if (!url) return [];
      const record = recordFromMatch(entry, url);
      return [{ url, record, filename: recordFilename(record, 'mp4') }];
    });
    if (targets.length === 0) throw new Error('No downloadable video variant (DRM-protected?)');
    return targets;
  };

  // -- Button styling -------------------------------------------------------
  const styleSheet = document.createElement('style');
  styleSheet.textContent = `
    .ot-x-dl-btn {
      position: absolute;
      top: 8px;
      right: 8px;
      z-index: 9999;
      width: 32px;
      height: 32px;
      border-radius: 9999px;
      background: rgba(15, 20, 25, 0.75);
      color: #fff;
      border: none;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      font-size: 16px;
      line-height: 1;
      backdrop-filter: blur(8px);
      transition: background-color 120ms ease, transform 120ms ease;
    }
    .ot-x-dl-btn:hover { background: rgba(29, 155, 240, 0.95); transform: scale(1.05); }
    .ot-x-dl-btn[disabled] { opacity: 0.85; cursor: progress; }
    .ot-x-dl-btn.ot-x-dl-done,
    .ot-x-dl-btn.ot-x-dl-done:hover {
      background: rgba(0, 186, 124, 0.95);
      transform: none;
    }
    .ot-x-dl-btn .ot-x-dl-pct {
      font-size: 11px;
      font-weight: 600;
      letter-spacing: -0.5px;
      font-feature-settings: 'tnum';
    }
    .ot-x-dl-host { position: relative; }
  `;
  (document.head || document.documentElement).appendChild(styleSheet);

  const SVG_DOWNLOAD =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">' +
    '<path d="M12 3a1 1 0 0 1 1 1v10.59l3.3-3.3a1 1 0 1 1 1.4 1.42l-5 5a1 1 0 0 1-1.4 0l-5-5a1 1 0 1 1 1.4-1.42L11 14.59V4a1 1 0 0 1 1-1zm-7 16h14a1 1 0 1 1 0 2H5a1 1 0 1 1 0-2z"/>' +
    '</svg>';

  const SVG_CHECK =
    '<svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor" aria-hidden="true">' +
    '<path d="M20.7 5.8a1 1 0 0 1 0 1.4l-10 10a1 1 0 0 1-1.4 0l-4.5-4.5a1 1 0 1 1 1.4-1.4l3.8 3.79 9.3-9.3a1 1 0 0 1 1.4 0z"/>' +
    '</svg>';

  // How long the checkmark stays up after a successful save.
  const DONE_BADGE_MS = 2000;

  const ensureRelativeHost = el => {
    const cs = getComputedStyle(el);
    if (cs.position === 'static') el.style.position = 'relative';
  };

  const attachButton = (host, onClick, title) => {
    if (host.querySelector(':scope > .ot-x-dl-btn')) return;
    ensureRelativeHost(host);
    const btn = document.createElement('button');
    btn.className = 'ot-x-dl-btn';
    btn.type = 'button';
    btn.title = title;
    btn.innerHTML = SVG_DOWNLOAD;
    const setProgress = pct => {
      if (pct == null) {
        btn.innerHTML = SVG_DOWNLOAD;
      } else {
        const display = Math.max(0, Math.min(99, Math.floor(pct * 100)));
        btn.innerHTML = `<span class="ot-x-dl-pct">${display}%</span>`;
      }
    };
    let doneTimer = null;
    const clearDone = () => {
      if (doneTimer !== null) clearTimeout(doneTimer);
      doneTimer = null;
      btn.classList.remove('ot-x-dl-done');
      btn.title = title;
    };
    const showDone = () => {
      btn.classList.add('ot-x-dl-done');
      btn.innerHTML = SVG_CHECK;
      btn.title = 'Saved';
      doneTimer = setTimeout(() => {
        clearDone();
        setProgress(null);
      }, DONE_BADGE_MS);
    };
    btn.addEventListener('click', async ev => {
      ev.preventDefault();
      ev.stopPropagation();
      clearDone();
      btn.disabled = true;
      setProgress(0);
      try {
        await onClick(setProgress);
        btn.disabled = false;
        showDone();
      } catch (err) {
        console.warn('[x-downloader]', err);
        btn.disabled = false;
        setProgress(null);
        alert(`Download failed: ${err.message || err}`);
      }
    });
    host.appendChild(btn);
  };

  // -- Decorate images ------------------------------------------------------
  const decorateImage = img => {
    const src = img.currentSrc || img.src;
    if (!src.includes('pbs.twimg.com/media/')) return;
    // Find the closest positioned ancestor that contains just this image,
    // so the button overlays the image rather than the whole tweet.
    const host = img.closest('[data-testid="tweetPhoto"]') || img.parentElement;
    if (!host || host.dataset.otXDl === '1') return;
    host.dataset.otXDl = '1';
    attachButton(host, async onProgress => saveMedia(await resolveImage(img), onProgress), 'Download original image');
  };

  // -- Decorate videos ------------------------------------------------------
  const decorateVideo = videoEl => {
    const article = videoEl.closest('article');
    if (!article) return;
    const host =
      videoEl.closest('[data-testid="videoPlayer"]') ||
      videoEl.closest('[data-testid="videoComponent"]') ||
      videoEl.parentElement;
    if (!host || host.dataset.otXDl === '1') return;
    host.dataset.otXDl = '1';
    attachButton(
      host,
      async onProgress => {
        const targets = await resolveVideos(videoEl, article);
        for (let i = 0; i < targets.length; i++) {
          await saveMedia(targets[i], onProgress);
          if (i < targets.length - 1) {
            // Jittered 400-1200ms gap to look like normal browsing rather than a burst.
            await new Promise(res => setTimeout(res, 400 + Math.random() * 800));
          }
        }
      },
      'Download video',
    );
  };

  // -- Scan + observe -------------------------------------------------------
  // A mutation can add the media element itself rather than a wrapper, so match
  // the root alongside its descendants.
  const forEachMatch = (root, selector, fn) => {
    if (root.matches?.(selector)) fn(root);
    root.querySelectorAll?.(selector).forEach(fn);
  };

  const scan = root => {
    const scope = root ?? document;
    forEachMatch(scope, 'img[src*="pbs.twimg.com/media/"]', decorateImage);
    forEachMatch(scope, 'video', videoEl => {
      enforceLoop(videoEl);
      decorateVideo(videoEl);
    });
  };

  const observer = new MutationObserver(mutations => {
    for (const mut of mutations) {
      for (const node of mut.addedNodes) {
        if (node.nodeType === 1) scan(node);
      }
    }
  });

  const start = () => {
    scan(document);
    observer.observe(document.body, { childList: true, subtree: true });
  };

  if (document.body) start();
  else document.addEventListener('DOMContentLoaded', start, { once: true });
})();
