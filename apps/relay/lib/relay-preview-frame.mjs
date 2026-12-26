// Dedicated preview frame for remote HTML page previews (GET /preview-frame).
// The app embeds it as <iframe sandbox="allow-scripts allow-forms
// allow-modals" referrerpolicy="no-referrer"> and posts one HTML document into
// it. The response CSP repeats that sandbox (never allow-same-origin, top
// navigation or popups): the page runs in an opaque origin and cannot reach
// the app's storage, pairing token or relay socket.
export const PREVIEW_FRAME_PATH = '/preview-frame';

export const PREVIEW_FRAME_CSP = [
  'sandbox allow-scripts allow-forms allow-modals',
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' blob: data: https:",
  "style-src 'unsafe-inline' data: https:",
  'img-src data: blob: https:',
  'font-src data: https:',
  'media-src data: blob: https:',
  'connect-src https:',
  // Embeds (YouTube, maps): https only, and they inherit this sandbox.
  'frame-src https:',
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'self'",
].join('; ');

const PREVIEW_FRAME_HEADERS = Object.freeze({
  'Content-Security-Policy': PREVIEW_FRAME_CSP,
  'Content-Type': 'text/html; charset=utf-8',
  'Cache-Control': 'public, max-age=300',
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
});

export const NETWORK_BLOCKED_PREVIEW_FRAME_CSP = [
  'sandbox allow-scripts allow-forms',
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval' blob: data:",
  "style-src 'unsafe-inline' data:",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "connect-src 'none'",
  "frame-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

const LOCK_PREVIEW_WINDOW = `
  for (var key of ['RTCPeerConnection', 'webkitRTCPeerConnection']) {
    Object.defineProperty(window, key, {
      value: undefined, configurable: false, writable: false, enumerable: false
    });
  }
  for (var name of ['HTMLIFrameElement', 'HTMLFrameElement', 'HTMLObjectElement', 'HTMLEmbedElement']) {
    var proto = window[name] && window[name].prototype;
    if (!proto) continue;
    for (var key of ['contentWindow', 'contentDocument']) {
      if (key in proto) {
        Object.defineProperty(proto, key, { get: function () { return null; }, configurable: false });
      }
    }
  }
  for (var key of ['src', 'srcdoc']) {
    Object.defineProperty(HTMLIFrameElement.prototype, key, { set: function () {}, configurable: false });
  }

  var selector = 'iframe,frame,object,embed,template';
  var liveSelector = 'iframe,frame,object,embed';
  var elementQuery = Function.call.bind(Element.prototype.querySelectorAll);
  var documentQuery = Function.call.bind(Document.prototype.querySelectorAll);
  var fragmentQuery = Function.call.bind(DocumentFragment.prototype.querySelectorAll);
  var matches = Function.call.bind(Element.prototype.matches);
  var remove = Function.call.bind(Element.prototype.remove);
  var removeAttribute = Function.call.bind(Element.prototype.removeAttribute);
  function getterOf(ctor, prop) {
    var desc = ctor && ctor.prototype && Object.getOwnPropertyDescriptor(ctor.prototype, prop);
    return desc && typeof desc.get === 'function' ? Function.call.bind(desc.get) : function (x) { return x[prop]; };
  }
  var nodeTypeOf = getterOf(typeof Node !== 'undefined' ? Node : null, 'nodeType');
  var namespaceOf = getterOf(Element, 'namespaceURI');
  var nodeListLength = getterOf(typeof NodeList !== 'undefined' ? NodeList : null, 'length');
  var nodeListItem = typeof NodeList !== 'undefined' && NodeList.prototype.item
    ? Function.call.bind(NodeList.prototype.item)
    : function (list, idx) { return list[idx]; };
  var templateContent = getterOf(HTMLTemplateElement, 'content');
  var iframeProto = HTMLIFrameElement.prototype;
  var isPrototypeOf = Function.call.bind(Object.prototype.isPrototypeOf);
  var blockedAttr = /^(?:src|srcdoc)$/i;
  var regexExec = Function.call.bind(RegExp.prototype.exec);
  var strSlice = Function.call.bind(String.prototype.slice);
  if (typeof Element.prototype.setAttribute === 'function') {
    var origSetAttribute = Function.call.bind(Element.prototype.setAttribute);
    Object.defineProperty(Element.prototype, 'setAttribute', {
      value: function (name, value) {
        if (isPrototypeOf(iframeProto, this) && regexExec(blockedAttr, '' + name)) return;
        return origSetAttribute(this, name, value);
      },
      configurable: false, writable: false
    });
  }
  if (typeof Element.prototype.setAttributeNS === 'function') {
    var origSetAttributeNS = Function.call.bind(Element.prototype.setAttributeNS);
    Object.defineProperty(Element.prototype, 'setAttributeNS', {
      value: function (ns, name, value) {
        if (isPrototypeOf(iframeProto, this) && regexExec(blockedAttr, '' + name)) return;
        return origSetAttributeNS(this, ns, name, value);
      },
      configurable: false, writable: false
    });
  }
  if (typeof Element.prototype.setAttributeNode === 'function') {
    var origSetAttrNode = Function.call.bind(Element.prototype.setAttributeNode);
    var attrNameOf = getterOf(typeof Attr !== 'undefined' ? Attr : null, 'name');
    Object.defineProperty(Element.prototype, 'setAttributeNode', {
      value: function (attr) {
        if (isPrototypeOf(iframeProto, this) && attr && regexExec(blockedAttr, '' + attrNameOf(attr))) return null;
        return origSetAttrNode(this, attr);
      },
      configurable: false, writable: false
    });
  }
  if (typeof Element.prototype.setAttributeNodeNS === 'function') {
    var origSetAttrNodeNS = Function.call.bind(Element.prototype.setAttributeNodeNS);
    var attrLocalOf = getterOf(typeof Attr !== 'undefined' ? Attr : null, 'localName');
    Object.defineProperty(Element.prototype, 'setAttributeNodeNS', {
      value: function (attr) {
        if (isPrototypeOf(iframeProto, this) && attr && regexExec(blockedAttr, '' + attrLocalOf(attr))) return null;
        return origSetAttrNodeNS(this, attr);
      },
      configurable: false, writable: false
    });
  }

  function stripElement(node) {
    if (namespaceOf(node) !== 'http://www.w3.org/1999/xhtml') return;
    if (matches(node, 'template')) {
      removeAttribute(node, 'shadowrootmode');
      stripFrames(templateContent(node));
    } else if (matches(node, selector)) {
      remove(node);
    }
  }
  function stripFrames(root) {
    var nodes;
    var type = nodeTypeOf(root);
    if (type === 1) {
      stripElement(root);
      nodes = elementQuery(root, selector);
    } else if (type === 9) {
      nodes = documentQuery(root, selector);
    } else if (type === 11) {
      nodes = fragmentQuery(root, selector);
    } else {
      return;
    }
    var count = nodeListLength(nodes);
    for (var i = 0; i < count; i++) stripElement(nodeListItem(nodes, i));
  }

  function stripLiveFrames(root) {
    var type = nodeTypeOf(root);
    var nodes = type === 9 ? documentQuery(root, liveSelector) : type === 11 ? fragmentQuery(root, liveSelector) : type === 1 ? elementQuery(root, liveSelector) : null;
    if (!nodes) return;
    var count = nodeListLength(nodes);
    for (var i = 0; i < count; i++) {
      var node = nodeListItem(nodes, i);
      if (namespaceOf(node) === 'http://www.w3.org/1999/xhtml') remove(node);
    }
  }

  var obsOpts = { __proto__: null, childList: true, subtree: true };
  var NativeMutationObserver = MutationObserver;
  var observeProto = NativeMutationObserver.prototype && typeof NativeMutationObserver.prototype.observe === 'function'
    ? Function.call.bind(NativeMutationObserver.prototype.observe)
    : function (obs, target, opts) { return obs.observe(target, opts); };
  var observer = new NativeMutationObserver(function () { stripLiveFrames(document); });
  var observe = function (target) { return observeProto(observer, target, obsOpts); };
  var attachShadow = Function.call.bind(Element.prototype.attachShadow);
  Object.defineProperty(Element.prototype, 'attachShadow', {
    value: function (options) {
      var opts = options && (typeof options === 'object' || typeof options === 'function')
        ? {
            __proto__: null,
            mode: options.mode,
            delegatesFocus: options.delegatesFocus,
            slotAssignment: options.slotAssignment,
            serializable: options.serializable,
            customElementRegistry: options.customElementRegistry,
            clonable: false
          }
        : options;
      var root = attachShadow(this, opts);
      var rootObserver = new NativeMutationObserver(function () { stripLiveFrames(root); });
      observeProto(rootObserver, root, obsOpts);
      return root;
    },
    configurable: false, writable: false
  });

  var NativeDOMParser = DOMParser;
  var parseFromString = Function.call.bind(DOMParser.prototype.parseFromString);
  var NativeXMLSerializer = typeof XMLSerializer !== 'undefined' ? XMLSerializer : null;
  var serializeToString = NativeXMLSerializer ? Function.call.bind(NativeXMLSerializer.prototype.serializeToString) : null;
  var doctypeOf = getterOf(Document, 'doctype');
  var docElementOf = getterOf(Document, 'documentElement');
  var docBodyOf = getterOf(Document, 'body');
  var outerHtmlOf = getterOf(Element, 'outerHTML');
  var innerHtmlOf = getterOf(Element, 'innerHTML');
  var stripPattern = /<(?:iframe|frame|object|embed|template)/i;
  var srmPattern = /shadowrootmode(?=\\s*=\\s*["']?\\s*(?:open|closed|[a-z]*&))/gi;
  function neutralizeShadowRoot(text) {
    srmPattern.lastIndex = 0;
    var m = regexExec(srmPattern, text);
    if (!m) return text;
    var out = '';
    var pos = 0;
    while (m) {
      out += strSlice(text, pos, m.index) + 'data-blocked-srm';
      pos = m.index + 14;
      m = regexExec(srmPattern, text);
    }
    return out + strSlice(text, pos);
  }
  function stripBeforeParsing(html) {
    var text = '' + html;
    // HTML start-tag names are literal ASCII, never character references.
    if (!regexExec(stripPattern, text)) return neutralizeShadowRoot(text);
    var inert = parseFromString(new NativeDOMParser(), text, 'text/html');
    stripFrames(inert);
    var dt = doctypeOf(inert);
    var doctype = dt && serializeToString ? serializeToString(new NativeXMLSerializer(), dt) : '';
    return neutralizeShadowRoot(doctype + outerHtmlOf(docElementOf(inert)));
  }
  function stripFragment(html) {
    var text = '' + html;
    if (!regexExec(stripPattern, text)) return neutralizeShadowRoot(text);
    var inert = parseFromString(new NativeDOMParser(), '<body>' + text + '</body>', 'text/html');
    stripFrames(inert);
    var body = docBodyOf(inert);
    return neutralizeShadowRoot(body ? innerHtmlOf(body) : '');
  }
  if (typeof Element.prototype.setHTMLUnsafe === 'function') {
    var origElSetHTMLUnsafe = Function.call.bind(Element.prototype.setHTMLUnsafe);
    Object.defineProperty(Element.prototype, 'setHTMLUnsafe', {
      value: function (html, options) {
        return arguments.length > 1
          ? origElSetHTMLUnsafe(this, stripFragment(html), options)
          : origElSetHTMLUnsafe(this, stripFragment(html));
      },
      configurable: false, writable: false
    });
  }
  if (typeof ShadowRoot !== 'undefined' && typeof ShadowRoot.prototype.setHTMLUnsafe === 'function') {
    var origSrSetHTMLUnsafe = Function.call.bind(ShadowRoot.prototype.setHTMLUnsafe);
    Object.defineProperty(ShadowRoot.prototype, 'setHTMLUnsafe', {
      value: function (html, options) {
        return arguments.length > 1
          ? origSrSetHTMLUnsafe(this, stripFragment(html), options)
          : origSrSetHTMLUnsafe(this, stripFragment(html));
      },
      configurable: false, writable: false
    });
  }
  if (typeof Document.parseHTMLUnsafe === 'function') {
    var origParseHTMLUnsafe = Document.parseHTMLUnsafe.bind(Document);
    Object.defineProperty(Document, 'parseHTMLUnsafe', {
      value: function (html, options) {
        return arguments.length > 1
          ? origParseHTMLUnsafe(stripBeforeParsing(html), options)
          : origParseHTMLUnsafe(stripBeforeParsing(html));
      },
      configurable: false, writable: false
    });
  }
  var origDocOpen = typeof Document.prototype.open === 'function' ? Function.call.bind(Document.prototype.open) : function (d) { return d.open(); };
  var origDocWrite = typeof Document.prototype.write === 'function' ? Function.call.bind(Document.prototype.write) : function (d, s) { return d.write(s); };
  var origDocClose = typeof Document.prototype.close === 'function' ? Function.call.bind(Document.prototype.close) : function (d) { return d.close(); };
  if (typeof Document.prototype.open === 'function') {
    Object.defineProperty(Document.prototype, 'open', {
      value: function () { return this; },
      configurable: false, writable: false
    });
  }
  if (typeof Document.prototype.write === 'function') {
    Object.defineProperty(Document.prototype, 'write', {
      value: function () {},
      configurable: false, writable: false
    });
  }
  if (typeof Document.prototype.writeln === 'function') {
    Object.defineProperty(Document.prototype, 'writeln', {
      value: function () {},
      configurable: false, writable: false
    });
  }`;

const WIDGET_CHANNEL = `
  if (typeof MessageChannel === 'function') {
    var channel = new MessageChannel();
    channel.port1.onmessage = function (event) {
      var data = event.data;
      if (received || !data || Object.prototype.toString.call(data) !== '[object Object]' ||
          data.type !== 'mixdog-preview-document' || typeof data.html !== 'string') return;
      received = true;
      channel.port1.onmessage = null;
      var html = stripBeforeParsing(data.html);
      var chart = typeof data.script === 'string';
      // Author HTML needs parser-ordered scripts. The fixed chart shell can reuse this document.
      if (!chart) origDocOpen(document);
      observe(document);
      window.mixdogWidgetPort = channel.port1;
      if (!chart) {
        origDocWrite(document, html);
        origDocClose(document);
        return;
      }
      document.documentElement.innerHTML = html;
      for (var node of document.querySelectorAll('script:not([type])')) {
        var script = document.createElement('script');
        script.text = node.hasAttribute('data-mixdog-chart') ? data.script : node.textContent;
        node.replaceWith(script);
      }
    };
    window.parent.postMessage({ type: 'mixdog-preview-ready' }, '*', [channel.port2]);
    return;
  }`;

function previewFrameHtml(strict) {
  return `<!doctype html>
<meta charset="utf-8">
<title>Preview</title>
<script>
(function () {${strict ? LOCK_PREVIEW_WINDOW : ''}
  var received = false;
  window.addEventListener('message', function (event) {
    if (received || event.source !== window.parent) return;
    var data = event.data;
    if (!data || Object.prototype.toString.call(data) !== '[object Object]' ||
        data.type !== 'mixdog-preview-document' || typeof data.html !== 'string') return;
    received = true;
    ${strict ? 'var html = stripBeforeParsing(data.html);' : ''}
    ${strict ? 'origDocOpen(document);' : 'document.open();'}
    ${strict ? 'observe(document);' : ''}
    ${strict ? 'origDocWrite(document, html);' : 'document.write(data.html);'}
    ${strict ? 'origDocClose(document);' : 'document.close();'}
  });${strict ? WIDGET_CHANNEL : ''}
  window.parent.postMessage({ type: 'mixdog-preview-ready' }, '*');
})();
</script>
`;
}

const PREVIEW_FRAME_HTML = previewFrameHtml(false);
export const NETWORK_BLOCKED_PREVIEW_FRAME_HTML = previewFrameHtml(true);

/** Answer a GET/HEAD for the preview frame. */
export function sendPreviewFrame(request, response) {
  const strict = new URL(request.url, 'http://localhost').searchParams.get('net') === 'none';
  const html = strict ? NETWORK_BLOCKED_PREVIEW_FRAME_HTML : PREVIEW_FRAME_HTML;
  response.writeHead(200, {
    ...PREVIEW_FRAME_HEADERS,
    'Content-Security-Policy': strict
      ? `${NETWORK_BLOCKED_PREVIEW_FRAME_CSP}; frame-ancestors 'self'`
      : PREVIEW_FRAME_CSP,
    'Content-Length': Buffer.byteLength(html),
  });
  response.end(request.method === 'HEAD' ? undefined : html);
}
