import argparse
import html
from html.parser import HTMLParser
import http.cookiejar
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request


DEFAULT_USER_AGENT = (
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) "
    "AppleWebKit/537.36 (KHTML, like Gecko) "
    "Chrome/125.0.0.0 Safari/537.36"
)
REQUEST_TIMEOUT = 20
MAX_PAGE_REDIRECTS = 5
MAX_BODY_BYTES = 2 * 1024 * 1024

VOID_HTML_TAGS = frozenset({
    "area", "base", "br", "col", "embed", "hr", "img", "input",
    "link", "meta", "param", "source", "track", "wbr",
})

COOKIE_ATTR_NAMES = frozenset({
    "path", "domain", "expires", "max-age", "samesite",
    "secure", "httponly", "priority", "partitioned", "version",
})

IGNORED_BODY_DOMAINS = (
    "w3.org",
    "schema.org",
    "htmx.org",
    "cloudflare.com",
    "challenges.cloudflare.com",
    "googleapis.com",
    "gstatic.com",
    "jsdelivr.net",
    "unpkg.com",
    "cdnjs.cloudflare.com",
    "twitter.com",
    "x.com",
    "discord.gg",
    "discord.com",
    "t.me",
    "telegram.me",
    "github.com",
    "reddit.com",
    "ko-fi.com",
)

NON_DOWNLOAD_PATHS = frozenset({
    "/login", "/signin", "/register", "/signup", "/terms", "/tos",
    "/privacy", "/dmca", "/faq", "/contact", "/report", "/abuse", "/about",
})

STATIC_ASSET_EXT_RE = re.compile(
    r"\.(?:css|js|mjs|map|svg|png|jpe?g|gif|webp|ico|woff2?|ttf|eot)(?:[?#]|$)",
    re.I,
)


class NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Prevent urllib from automatically following HTTP 30x redirects."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def is_fuckingfast_hostname(hostname):
    return bool(re.search(r"(^|\.)fuckingfast\.co$", hostname or "", re.I))


def strip_fragment(url):
    parts = urllib.parse.urlsplit(url)
    return urllib.parse.urlunsplit((parts.scheme, parts.netloc, parts.path, parts.query, ""))


def origin_of(url):
    parts = urllib.parse.urlsplit(url)
    return "%s://%s" % (parts.scheme, parts.netloc)


def file_id_of(url):
    parts = [segment for segment in urllib.parse.urlsplit(url).path.split("/") if segment]
    if len(parts) >= 3 and parts[-1].lower() == "go" and parts[-3].lower() == "f":
        return parts[-2]
    return parts[-1] if parts else ""


def absolutize(url, base_url):
    if not url:
        return ""
    cleaned = html.unescape(str(url).strip()).replace("\\/", "/")
    try:
        return urllib.parse.urljoin(base_url, cleaned)
    except Exception:
        return cleaned


def _normalize_for_compare(url):
    parts = urllib.parse.urlsplit(url)
    path = parts.path.rstrip("/") or "/"
    return (parts.scheme.lower(), parts.netloc.lower(), path, parts.query)


def is_likely_direct_download_url(candidate, page_url=""):
    if not candidate or not isinstance(candidate, str):
        return False
    candidate = candidate.strip()
    if not re.match(r"^https?://", candidate, re.I):
        return False

    parts = urllib.parse.urlsplit(candidate)
    if not parts.netloc:
        return False

    host = (parts.hostname or "").lower()
    path_lower = (parts.path or "").lower()

    if host == "challenges.cloudflare.com" or host.endswith(".challenges.cloudflare.com"):
        return False
    if "/cdn-cgi/" in path_lower:
        return False
    if is_fuckingfast_hostname(host):
        if path_lower in ("", "/"):
            return False
        if re.match(r"^/f/[^/]+/go/?$", path_lower):
            return False
        if page_url and _normalize_for_compare(candidate) == _normalize_for_compare(page_url):
            return False
    elif page_url and _normalize_for_compare(candidate) == _normalize_for_compare(page_url):
        return False

    return True


def is_direct_dl_path(url):
    parts = urllib.parse.urlsplit(url)
    host = (parts.hostname or "").lower()
    path_lower = (parts.path or "").lower()
    if "/dl/" in path_lower:
        return True
    if host.startswith("dl.") and is_fuckingfast_hostname(host) and path_lower not in ("", "/"):
        return True
    return False


def _header_get(headers, name):
    if headers is None:
        return None
    if hasattr(headers, "get"):
        val = headers.get(name)
        if val is not None:
            return val
    target = name.lower()
    if hasattr(headers, "items"):
        for k, v in headers.items():
            if str(k).lower() == target:
                return v
    return None


def _parse_hx_location_value(raw_value):
    text = str(raw_value).strip()
    if text.startswith("{"):
        try:
            obj = json.loads(text)
            if isinstance(obj, dict):
                for key in ("path", "url", "redirect", "location"):
                    val = obj.get(key)
                    if isinstance(val, str) and val.strip():
                        return val.strip()
        except Exception:
            return None
    return text


def read_redirect(headers, base_url):
    if headers is None:
        return None
    for header_name in ("hx-redirect", "hx-location", "location"):
        raw = _header_get(headers, header_name)
        if not raw:
            continue
        if header_name == "hx-location":
            raw = _parse_hx_location_value(raw)
        if raw:
            return absolutize(raw, base_url)
    return None


def extract_direct_link_from_html(body, base_url):
    if not body:
        return None

    normalized = body.replace("\\/", "/")
    patterns = (
        r'window\.open\(\s*["\']((?:https?:\/\/(?:[a-z0-9-]+\.)*fuckingfast\.co)?\/dl\/[^"\'\s<>]+)["\']',
        r'href\s*=\s*["\']((?:https?:\/\/(?:[a-z0-9-]+\.)*fuckingfast\.co)?\/dl\/[^"\'\s<>]+)["\']',
        r'(?:window\.)?location(?:\.href)?\s*=\s*["\']((?:https?:\/\/(?:[a-z0-9-]+\.)*fuckingfast\.co)?\/dl\/[^"\'\s<>]+)["\']',
        r'(https?:\/\/(?:[a-z0-9-]+\.)*fuckingfast\.co\/dl\/[^\s"\'<>\\]+)',
    )

    for pattern in patterns:
        match = re.search(pattern, normalized, re.I)
        if match:
            candidate = absolutize(match.group(1), base_url)
            candidate = candidate.rstrip(");,]")
            if is_likely_direct_download_url(candidate, base_url):
                return candidate
    return None


def _is_ignored_body_url(url):
    parts = urllib.parse.urlsplit(url)
    host = (parts.hostname or "").lower()
    path_lower = (parts.path or "").rstrip("/").lower()
    for domain in IGNORED_BODY_DOMAINS:
        if host == domain or host.endswith("." + domain):
            return True
    if path_lower in NON_DOWNLOAD_PATHS:
        return True
    if STATIC_ASSET_EXT_RE.search(parts.path or ""):
        return True
    return False


def _looks_like_full_html_document(body):
    sample = (body or "")[:2048].lower()
    return "<!doctype html" in sample or ("<html" in sample and "<body" in sample)


def extract_url_from_post_body(body, base_url, page_url=""):
    if not body:
        return None

    direct = extract_direct_link_from_html(body, base_url)
    if direct:
        return direct

    stripped = body.strip()
    if stripped.startswith("{"):
        try:
            payload = json.loads(stripped)
            if isinstance(payload, dict):
                for key in (
                    "directUrl", "direct_url", "downloadUrl", "download_url",
                    "url", "link", "redirect", "location", "path",
                ):
                    val = payload.get(key)
                    if isinstance(val, str) and val.strip():
                        candidate = absolutize(val, base_url)
                        if is_likely_direct_download_url(candidate, page_url) and not _is_ignored_body_url(candidate):
                            return candidate
        except Exception:
            pass

    normalized = body.replace("\\/", "/")
    is_full_html = _looks_like_full_html_document(normalized)
    matches = re.findall(r'https?://[^\s"\'<>\\]+', normalized, re.I)
    fallback_candidates = []
    for raw in matches:
        candidate = html.unescape(raw).rstrip(");,]")
        if not is_likely_direct_download_url(candidate, page_url):
            continue
        if _is_ignored_body_url(candidate):
            continue
        if is_direct_dl_path(candidate):
            return candidate
        if not is_full_html:
            fallback_candidates.append(candidate)

    for candidate in fallback_candidates:
        if "download" in candidate.lower():
            return candidate
    if fallback_candidates:
        return fallback_candidates[0]
    return None


def detect_challenge(status_code, headers, body):
    if _header_get(headers, "cf-mitigated") == "challenge":
        return "Cloudflare challenge"
    if body:
        lower = body.lower()
        if "just a moment..." in lower and "cloudflare" in lower:
            return "Cloudflare challenge"
        if "cf-turnstile" in lower or "challenges.cloudflare.com/turnstile" in lower:
            return "Cloudflare Turnstile challenge"
        if "g-recaptcha" in lower:
            return "reCAPTCHA challenge"
        if "h-captcha" in lower:
            return "hCaptcha challenge"
    if status_code == 403 and (_header_get(headers, "server") or "").lower() == "cloudflare":
        return "Cloudflare 403"
    return None


def parse_cookie_string(raw):
    pairs = []
    if not raw:
        return pairs
    for line in str(raw).splitlines():
        line = line.strip()
        if not line:
            continue
        for chunk in line.split(";"):
            chunk = chunk.strip()
            if "=" not in chunk:
                continue
            name, value = chunk.split("=", 1)
            name = name.strip()
            value = value.strip()
            if not name or name.lower() in COOKIE_ATTR_NAMES:
                continue
            pairs.append((name, value))
    return pairs


def populate_cookie_jar(jar, raw_cookies, host):
    if not raw_cookies or not host:
        return
    domain = ".fuckingfast.co" if is_fuckingfast_hostname(host) else host
    domain_specified = domain.startswith(".")
    for name, value in parse_cookie_string(raw_cookies):
        cookie = http.cookiejar.Cookie(
            version=0,
            name=name,
            value=value,
            port=None,
            port_specified=False,
            domain=domain,
            domain_specified=domain_specified,
            domain_initial_dot=domain_specified,
            path="/",
            path_specified=True,
            secure=False,
            expires=None,
            discard=True,
            comment=None,
            comment_url=None,
            rest={},
            rfc2109=False,
        )
        jar.set_cookie(cookie)


class PageDOMParser(HTMLParser):
    """Lightweight stdlib HTML parser to extract forms and HTMX download triggers."""

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.forms = []
        self.triggers = []
        self._stack = []
        self._form_stack = []
        self._active_triggers = []
        self._textarea = None
        self._select = None
        self._option = None

    def _current_form_idx(self):
        return self._form_stack[-1][0] if self._form_stack else None

    def _inherited_attr(self, attr_name):
        for _tag, attrs in reversed(self._stack):
            val = attrs.get(attr_name)
            if val:
                return val
        return ""

    def handle_starttag(self, tag, attrs_list):
        tag_lower = tag.lower()
        attrs = {}
        for k, v in attrs_list:
            if k:
                attrs[k.lower()] = "" if v is None else v

        is_void = tag_lower in VOID_HTML_TAGS

        if tag_lower == "form":
            form_obj = {
                "attrs": attrs,
                "action": attrs.get("action", ""),
                "method": (attrs.get("method", "POST") or "POST").upper(),
                "entries": [],
            }
            form_idx = len(self.forms)
            self.forms.append(form_obj)
            if not is_void:
                self._form_stack.append((form_idx, len(self._stack)))

        form_idx = self._current_form_idx()

        if tag_lower == "input" and form_idx is not None:
            if "disabled" not in attrs:
                name = attrs.get("name", "")
                input_type = (attrs.get("type", "text") or "text").lower()
                if name and input_type not in ("submit", "button", "reset", "image", "file"):
                    if input_type in ("checkbox", "radio"):
                        if "checked" in attrs:
                            self.forms[form_idx]["entries"].append((name, attrs.get("value", "on")))
                    else:
                        self.forms[form_idx]["entries"].append((name, attrs.get("value", "")))

        elif tag_lower == "textarea" and form_idx is not None:
            if "disabled" not in attrs and attrs.get("name"):
                self._textarea = {"form_idx": form_idx, "name": attrs["name"], "chunks": []}

        elif tag_lower == "select" and form_idx is not None:
            if "disabled" not in attrs and attrs.get("name"):
                self._select = {
                    "form_idx": form_idx,
                    "name": attrs["name"],
                    "multiple": "multiple" in attrs,
                    "options": [],
                }

        elif tag_lower == "option" and self._select is not None:
            self._option = {
                "value": attrs.get("value"),
                "selected": "selected" in attrs,
                "disabled": "disabled" in attrs,
                "chunks": [],
            }

        has_hx = any(k in attrs for k in ("hx-post", "data-hx-post", "hx-get", "data-hx-get"))
        if has_hx or tag_lower in ("a", "button"):
            inherited_vals = self._inherited_attr("hx-vals") or self._inherited_attr("data-hx-vals")
            inherited_target = self._inherited_attr("hx-target") or self._inherited_attr("data-hx-target")
            trigger = {
                "tag": tag_lower,
                "attrs": attrs,
                "form_idx": form_idx,
                "text_chunks": [],
                "inherited_vals": inherited_vals,
                "inherited_target": inherited_target,
                "depth": len(self._stack),
            }
            self.triggers.append(trigger)
            if not is_void:
                self._active_triggers.append(trigger)

        if not is_void:
            self._stack.append((tag_lower, attrs))

    def handle_data(self, data):
        if self._textarea is not None:
            self._textarea["chunks"].append(data)
        if self._option is not None:
            self._option["chunks"].append(data)
        for trigger in self._active_triggers:
            trigger["text_chunks"].append(data)

    def handle_endtag(self, tag):
        tag_lower = tag.lower()
        if tag_lower in VOID_HTML_TAGS:
            return

        if tag_lower == "textarea" and self._textarea is not None:
            self.forms[self._textarea["form_idx"]]["entries"].append(
                (self._textarea["name"], "".join(self._textarea["chunks"]))
            )
            self._textarea = None

        elif tag_lower == "option" and self._option is not None:
            text_val = "".join(self._option["chunks"]).strip()
            val = text_val if self._option["value"] is None else self._option["value"]
            self._select["options"].append({
                "value": val,
                "selected": self._option["selected"],
                "disabled": self._option["disabled"],
            })
            self._option = None

        elif tag_lower == "select" and self._select is not None:
            sel = self._select
            selected_opts = [o for o in sel["options"] if o["selected"] and not o["disabled"]]
            if not selected_opts and not sel["multiple"]:
                first_enabled = [o for o in sel["options"] if not o["disabled"]]
                if first_enabled:
                    selected_opts = [first_enabled[0]]
            for opt in selected_opts:
                self.forms[sel["form_idx"]]["entries"].append((sel["name"], opt["value"]))
            self._select = None

        # Pop matching tag from stack
        pop_idx = None
        for idx in range(len(self._stack) - 1, -1, -1):
            if self._stack[idx][0] == tag_lower:
                pop_idx = idx
                break
        if pop_idx is not None:
            del self._stack[pop_idx:]
            self._active_triggers = [t for t in self._active_triggers if t["depth"] < pop_idx]
            self._form_stack = [item for item in self._form_stack if item[1] < pop_idx]


def _parse_hx_vals(raw_text):
    if not raw_text:
        return {}
    text = raw_text.strip()
    if text.lower().startswith("js:"):
        return {}
    try:
        parsed = json.loads(text)
        if isinstance(parsed, dict):
            return parsed
    except Exception:
        pass
    return {}


def find_trigger(parsed_doc, file_id):
    id_marker = "/%s/" % file_id if file_id else ""
    id_suffix = "/%s" % file_id if file_id else ""

    # Priority 1: hx-post / data-hx-post referencing this file_id
    if file_id:
        for t in parsed_doc.triggers:
            hx_post = t["attrs"].get("hx-post") or t["attrs"].get("data-hx-post") or ""
            if hx_post and (id_marker in hx_post or hx_post.endswith(id_suffix)):
                return t

    # Priority 2: any element with hx-post / data-hx-post
    for t in parsed_doc.triggers:
        hx_post = t["attrs"].get("hx-post") or t["attrs"].get("data-hx-post") or ""
        if hx_post:
            return t

    # Priority 3: <a> or <button> whose text matches /download/i
    for t in parsed_doc.triggers:
        if t["tag"] in ("a", "button"):
            text = "".join(t["text_chunks"])
            if re.search(r"download", text, re.I):
                return t

    # Priority 4: hx-get / data-hx-get referencing file_id, then any hx-get
    if file_id:
        for t in parsed_doc.triggers:
            hx_get = t["attrs"].get("hx-get") or t["attrs"].get("data-hx-get") or ""
            if hx_get and (id_marker in hx_get or hx_get.endswith(id_suffix)):
                return t
    for t in parsed_doc.triggers:
        hx_get = t["attrs"].get("hx-get") or t["attrs"].get("data-hx-get") or ""
        if hx_get:
            return t

    return None


def build_request_descriptor(file_id, page_url, trigger=None, form_entries=None, method="POST"):
    trigger = trigger or {}
    form_entries = form_entries or []

    params = {}
    for key, value in (trigger.get("values") or {}).items():
        params[str(key)] = str(value)
    for key, value in form_entries:
        params[str(key)] = str(value)

    headers = {
        "HX-Request": "true",
        "HX-Current-URL": page_url,
    }
    if method == "POST":
        headers["Content-Type"] = "application/x-www-form-urlencoded"

    target = trigger.get("target") or ""
    if target:
        headers["HX-Target"] = target.lstrip("#")
    trigger_id = trigger.get("id") or ""
    if trigger_id:
        headers["HX-Trigger"] = trigger_id
    trigger_name = trigger.get("name") or ""
    if trigger_name:
        headers["HX-Trigger-Name"] = trigger_name

    default_path = "/f/%s/go" % urllib.parse.quote(file_id, safe="")
    path = trigger.get("path") or default_path

    return {
        "method": method,
        "path": path,
        "params": params,
        "headers": headers,
    }


def inspect_request(html_text, file_id, page_url):
    parser = PageDOMParser()
    parser.feed(html_text or "")
    parser.close()

    trigger_node = find_trigger(parser, file_id)
    attrs = trigger_node["attrs"] if trigger_node else {}

    # If the download trigger is a direct <a href=".../dl/..."> without HTMX, short-circuit
    if trigger_node and trigger_node["tag"] == "a" and not (
        attrs.get("hx-post") or attrs.get("data-hx-post") or attrs.get("hx-get") or attrs.get("data-hx-get")
    ):
        href = attrs.get("href", "").strip()
        if href and not href.startswith(("#", "javascript:")):
            candidate = absolutize(href, page_url)
            if is_direct_dl_path(candidate) and is_likely_direct_download_url(candidate, page_url):
                return {"direct_url": candidate, "descriptor": None}

    form = None
    if trigger_node and trigger_node["form_idx"] is not None:
        form = parser.forms[trigger_node["form_idx"]]
    elif parser.forms:
        form = parser.forms[0]

    form_entries = list(form["entries"]) if form else []

    values = {}
    if trigger_node and trigger_node["inherited_vals"]:
        values.update(_parse_hx_vals(trigger_node["inherited_vals"]))
    own_vals_text = attrs.get("hx-vals") or attrs.get("data-hx-vals") or ""
    if own_vals_text:
        values.update(_parse_hx_vals(own_vals_text))

    hx_post = attrs.get("hx-post") or attrs.get("data-hx-post") or ""
    hx_get = attrs.get("hx-get") or attrs.get("data-hx-get") or ""

    method = "POST"
    path = ""
    if hx_post:
        method = "POST"
        path = hx_post
    elif hx_get:
        method = "GET"
        path = hx_get
    elif form and form["action"] and not form["action"].strip().startswith(("#", "javascript:")):
        method = form["method"] if form["method"] in ("GET", "POST") else "POST"
        path = form["action"].strip()

    target = (
        attrs.get("hx-target")
        or attrs.get("data-hx-target")
        or (trigger_node["inherited_target"] if trigger_node else "")
    )

    descriptor = build_request_descriptor(
        file_id=file_id,
        page_url=page_url,
        trigger={
            "path": path,
            "target": target,
            "id": attrs.get("id", ""),
            "name": attrs.get("name", ""),
            "values": values,
        },
        form_entries=form_entries,
        method=method,
    )
    return {"direct_url": None, "descriptor": descriptor}


def make_opener(cookie_jar, proxy_url=None):
    handlers = [
        NoRedirectHandler(),
        urllib.request.HTTPCookieProcessor(cookie_jar),
    ]
    if proxy_url and re.match(r"^https?://", proxy_url.strip(), re.I):
        clean_proxy = proxy_url.strip()
        handlers.append(urllib.request.ProxyHandler({"http": clean_proxy, "https": clean_proxy}))
    return urllib.request.build_opener(*handlers)


def do_request(opener, url, method="GET", headers=None, body=None, timeout=REQUEST_TIMEOUT):
    req = urllib.request.Request(url, data=body, headers=headers or {}, method=method)
    try:
        with opener.open(req, timeout=timeout) as resp:
            raw = resp.read(MAX_BODY_BYTES)
            text = raw.decode("utf-8", errors="replace")
            return resp.status, resp.headers, text
    except urllib.error.HTTPError as err:
        try:
            raw = err.read(MAX_BODY_BYTES) if err.fp else b""
            text = raw.decode("utf-8", errors="replace")
        except Exception:
            text = ""
        finally:
            try:
                err.close()
            except Exception:
                pass
        return err.code, err.headers, text


def strategy_fast(opener, clean_url, file_id, user_agent):
    origin = origin_of(clean_url)
    post_url = "%s/f/%s/go" % (origin, urllib.parse.quote(file_id, safe=""))
    headers = {
        "User-Agent": user_agent,
        "Accept": "*/*",
        "Accept-Language": "en-US,en;q=0.9",
        "Content-Type": "application/x-www-form-urlencoded",
        "HX-Request": "true",
        "HX-Current-URL": clean_url,
        "Origin": origin,
        "Referer": clean_url,
    }

    status, resp_headers, body = do_request(opener, post_url, method="POST", headers=headers, body=b"")

    redirect = read_redirect(resp_headers, origin)
    if redirect and is_likely_direct_download_url(redirect, clean_url):
        return redirect

    if 200 <= status < 300:
        body_url = extract_url_from_post_body(body, origin, clean_url)
        if body_url:
            return body_url
        raise RuntimeError("missing redirect")

    challenge = detect_challenge(status, resp_headers, body)
    if challenge:
        raise RuntimeError("HTTP %d (%s)" % (status, challenge))
    raise RuntimeError("HTTP %d" % status)


def strategy_from_html(opener, html_text, page_url, file_id, user_agent):
    # First check direct download URL embedded in HTML (existing method)
    direct = extract_direct_link_from_html(html_text, page_url)
    if direct:
        return direct

    inspection = inspect_request(html_text, file_id, page_url)
    if inspection.get("direct_url"):
        return inspection["direct_url"]

    descriptor = inspection["descriptor"]
    origin = origin_of(page_url)
    target_url = absolutize(descriptor["path"], page_url)
    target_origin = origin_of(target_url)

    req_headers = {
        "User-Agent": user_agent,
        "Accept": "*/*",
        "Accept-Language": "en-US,en;q=0.9",
        "Origin": origin,
        "Referer": page_url,
    }
    req_headers.update(descriptor["headers"])

    encoded_params = urllib.parse.urlencode(descriptor["params"])
    if descriptor["method"] == "GET":
        if encoded_params:
            sep = "&" if "?" in target_url else "?"
            target_url = target_url + sep + encoded_params
        status, resp_headers, body = do_request(opener, target_url, method="GET", headers=req_headers)
    else:
        status, resp_headers, body = do_request(
            opener,
            target_url,
            method="POST",
            headers=req_headers,
            body=encoded_params.encode("utf-8"),
        )

    redirect = read_redirect(resp_headers, target_origin)
    if redirect and is_likely_direct_download_url(redirect, page_url):
        return redirect

    if 200 <= status < 300:
        body_url = extract_url_from_post_body(body, target_origin, page_url)
        if body_url:
            return body_url
        raise RuntimeError("missing redirect")

    challenge = detect_challenge(status, resp_headers, body)
    if not challenge:
        page_challenge = detect_challenge(200, {}, html_text)
        if page_challenge:
            challenge = page_challenge
    if challenge:
        raise RuntimeError("HTTP %d (%s)" % (status, challenge))
    raise RuntimeError("HTTP %d" % status)


def fetch_page_html(opener, clean_url, user_agent):
    current_url = clean_url
    headers = {
        "User-Agent": user_agent,
        "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
    }

    for _ in range(MAX_PAGE_REDIRECTS):
        status, resp_headers, body = do_request(opener, current_url, method="GET", headers=headers)

        redirect = read_redirect(resp_headers, current_url)
        if status in (301, 302, 303, 307, 308) and redirect:
            if is_direct_dl_path(redirect) or not is_fuckingfast_hostname(urllib.parse.urlsplit(redirect).hostname):
                if is_likely_direct_download_url(redirect, current_url):
                    return ("direct", redirect)
            current_url = strip_fragment(redirect)
            continue

        if redirect and is_direct_dl_path(redirect) and is_likely_direct_download_url(redirect, current_url):
            return ("direct", redirect)

        if 200 <= status < 300:
            is_interstitial = (
                _header_get(resp_headers, "cf-mitigated") == "challenge"
                or ("just a moment..." in body.lower() and "cloudflare" in body.lower())
            )
            if is_interstitial and not extract_direct_link_from_html(body, current_url):
                raise RuntimeError("Cloudflare challenge")
            return ("html", (current_url, body))

        challenge = detect_challenge(status, resp_headers, body)
        if challenge:
            raise RuntimeError("HTTP %d (%s)" % (status, challenge))
        raise RuntimeError("HTTP %d" % status)

    raise RuntimeError("too many redirects")


def resolve_link(raw_url, cookies="", html_text=None, user_agent=None, proxy_url=None, mode="auto"):
    clean_url = strip_fragment(raw_url)
    parsed = urllib.parse.urlsplit(clean_url)
    if parsed.scheme not in ("http", "https") or not parsed.netloc:
        raise ValueError("Invalid URL: %s" % raw_url)

    file_id = file_id_of(clean_url)
    if not file_id:
        raise ValueError("Could not extract file ID from URL: %s" % raw_url)

    ua = user_agent or DEFAULT_USER_AGENT
    cookie_jar = http.cookiejar.CookieJar()
    populate_cookie_jar(cookie_jar, cookies, parsed.hostname or "")
    opener = make_opener(cookie_jar, proxy_url=proxy_url)

    errors = []

    # Strategy 1: Fast HTMX POST /f/<id>/go (matches FFBypasser strategyFast)
    if mode != "page-only":
        try:
            return strategy_fast(opener, clean_url, file_id, ua)
        except Exception as err:
            errors.append("fast: %s" % err)

    # Strategy 2: Pre-fetched HTML (e.g. provided by FDM's downloadUrlAsUtf8Text)
    if html_text:
        try:
            return strategy_from_html(opener, html_text, clean_url, file_id, ua)
        except Exception as err:
            errors.append("prefetched page: %s" % err)

    # Strategy 3: Fetch page HTML, check direct /dl/ link, then inspect DOM & submit HTMX request
    if mode != "page-only":
        try:
            kind, payload = fetch_page_html(opener, clean_url, ua)
            if kind == "direct":
                return payload
            final_page_url, fetched_html = payload
            final_id = file_id_of(final_page_url) or file_id
            default_fast_path = "/f/%s/go" % urllib.parse.quote(final_id, safe="")
            attempted_identical_fast = False
            try:
                inspection_preview = inspect_request(fetched_html, final_id, final_page_url)
                desc = inspection_preview.get("descriptor") or {}
                hdrs = desc.get("headers") or {}
                attempted_identical_fast = (
                    desc.get("method") == "POST"
                    and desc.get("path") == default_fast_path
                    and not desc.get("params")
                    and not any(k in hdrs for k in ("HX-Target", "HX-Trigger", "HX-Trigger-Name"))
                )
            except Exception:
                attempted_identical_fast = False

            try:
                return strategy_from_html(opener, fetched_html, final_page_url, final_id, ua)
            except Exception as err:
                errors.append("page: %s" % err)

            # Retry fast POST once with session cookies obtained from GET if page strategy used a different request
            if not attempted_identical_fast:
                try:
                    return strategy_fast(opener, final_page_url, final_id, ua)
                except Exception as err:
                    errors.append("fast-with-cookies: %s" % err)
        except Exception as err:
            errors.append("load: %s" % err)

    raise RuntimeError(" | ".join(errors) if errors else "unable to resolve direct link")


def _read_optional_file(path):
    if not path or not os.path.isfile(path):
        return ""
    with open(path, "r", encoding="utf-8", errors="replace") as handle:
        return handle.read()


def main(argv=None):
    arg_parser = argparse.ArgumentParser(description="Resolve direct download URL from fuckingfast.co")
    arg_parser.add_argument("url", help="fuckingfast.co file URL")
    arg_parser.add_argument("--cookies-file", default="", help="Path to file containing cookies")
    arg_parser.add_argument("--html-file", default="", help="Path to file containing pre-fetched HTML")
    arg_parser.add_argument("--user-agent", default="", help="User-Agent header")
    arg_parser.add_argument("--proxy", default="", help="HTTP/HTTPS proxy URL")
    arg_parser.add_argument("--mode", choices=("auto", "page-only"), default="auto", help="Resolution mode")
    args = arg_parser.parse_args(argv)

    cookies = _read_optional_file(args.cookies_file)
    html_text = _read_optional_file(args.html_file) or None

    try:
        direct_url = resolve_link(
            args.url,
            cookies=cookies,
            html_text=html_text,
            user_agent=args.user_agent or None,
            proxy_url=args.proxy or None,
            mode=args.mode,
        )
        print(direct_url.strip())
        return 0
    except Exception as err:
        print("ERROR: %s" % err, file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
