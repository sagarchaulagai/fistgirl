var msParser = (function()
{
    // Support the project: https://ko-fi.com/sagarchaulagain
    var DEFAULT_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";

    function MsParser()
    {
    }

    MsParser.prototype = {

        parse: function (obj)
        {
            var url = String(obj.url);
            console.log("FDM msParser: Starting parse for URL: " + url);

            var self = this;
            var cookiesStr = self.serializeCookies(obj.cookies);
            var userAgent = self.resolveUserAgent(obj.userAgent);

            return new Promise(function(resolve, reject)
            {
                try
                {
                    // Extract direct download link from fuckingfast.co URL
                    self.extractFuckingFastDirectLink(url, obj.requestId || 0, obj.interactive || false, cookiesStr, userAgent)
                        .then(function (directLink) {
                            console.log("FDM msParser: Successfully extracted direct link: " + directLink.substring(0, 50) + "...");

                            var title = self.getFileNameFromUrl(url);
                            if (!title || title.length === 0) {
                                title = "download";
                            }

                            // Always extract extension for FDM, but handle filename carefully
                            var fileExtension = self.getFileExtension(url) || 'bin';
                            var hasExtension = title.match(/\.[a-zA-Z0-9]{1,10}$/);

                            // If title already has extension, remove it to prevent duplication
                            // FDM will add the extension from the ext field
                            var cleanTitle = title;
                            if (hasExtension && fileExtension) {
                                // Remove the extension from title since FDM will add it from ext field
                                cleanTitle = title.replace(/\.[a-zA-Z0-9]{1,10}$/, '');
                            }

                            console.log("FDM msParser: Original title: " + title + ", clean title: " + cleanTitle + ", ext: " + fileExtension);

                            // Return single media format - always include ext field for FDM
                            var formatObj = {
                                url: directLink,
                                protocol: /^https:\/\//i.test(directLink) ? 'https' : 'http',
                                ext: fileExtension,
                                format_id: 'direct_download'
                            };

                            var result = {
                                title: cleanTitle,
                                webpage_url: url,
                                formats: [formatObj]
                            };

                            resolve(result);
                        })
                        .catch(function (error) {
                            console.log("FDM msParser: Failed to extract direct link: " + error);
                            reject({ error: "Failed to extract direct download link: " + error, isParseError: true });
                        });
                }
                catch (e)
                {
                    console.log("FDM msParser: Parse error: " + e.message);
                    reject({error: e.message, isParseError: true});
                }
            });
        },

        isSupportedSource: function(url)
        {
            // Support fuckingfast.co and subdomains (but not direct /dl/ URLs to prevent recursion)
            return /^https?:\/\/(?:[a-z0-9-]+\.)*fuckingfast\.co\/.+/i.test(url) && !/\/dl\//i.test(url);
        },

        supportedSourceCheckPriority: function()
        {
            return 0x7FFFFFFF - 1; // Slightly lower priority than playlist parser
        },

        isPossiblySupportedSource: function(obj)
        {
            return false;
        },

        minIntevalBetweenQueryInfoDownloads: function()
        {
            return 500; // 500ms between individual downloads
        },

        // Helper methods
        stripFragment: function (url) {
            if (!url || typeof url !== 'string') {
                return "";
            }
            var hashIndex = url.indexOf('#');
            return hashIndex === -1 ? url : url.substring(0, hashIndex);
        },

        originOf: function (url) {
            var match = String(url || "").match(/^(https?:\/\/[^\/\?#]+)/i);
            return match ? match[1] : "https://fuckingfast.co";
        },

        absolutizeUrl: function (candidate, baseUrl) {
            if (!candidate || typeof candidate !== 'string') {
                return null;
            }
            var cleaned = candidate.trim()
                .replace(/\\\//g, '/')
                .replace(/&amp;/gi, '&')
                .replace(/[);\],]+$/, '');
            if (/^https?:\/\//i.test(cleaned)) {
                return cleaned;
            }
            if (cleaned.indexOf('//') === 0) {
                var schemeMatch = String(baseUrl || "").match(/^(https?:)/i);
                return (schemeMatch ? schemeMatch[1] : 'https:') + cleaned;
            }
            if (cleaned.indexOf('/') === 0) {
                return this.originOf(baseUrl) + cleaned;
            }
            return null;
        },

        serializeCookies: function (cookies) {
            if (!cookies) {
                return "";
            }
            if (Array.isArray(cookies)) {
                var parts = [];
                for (var i = 0; i < cookies.length; i++) {
                    var c = cookies[i];
                    if (!c || !c.name) {
                        continue;
                    }
                    if (c.domain) {
                        var dom = String(c.domain).replace(/^\./, '');
                        if (!/(^|\.)fuckingfast\.co$/i.test(dom)) {
                            continue;
                        }
                    }
                    parts.push(c.name + "=" + (c.value !== undefined && c.value !== null ? c.value : ""));
                }
                return parts.join("\n");
            }
            if (typeof cookies === "string") {
                return cookies;
            }
            return "";
        },

        mergeCookieStrings: function (firstStr, secondStr) {
            var orderedNames = [];
            var map = {};
            var attrNames = {
                path: true, domain: true, expires: true, "max-age": true,
                samesite: true, secure: true, httponly: true, priority: true,
                partitioned: true, version: true
            };

            function ingest(raw) {
                if (!raw || typeof raw !== 'string') {
                    return;
                }
                var lines = raw.split(/\r?\n/);
                for (var i = 0; i < lines.length; i++) {
                    var chunks = lines[i].split(';');
                    for (var j = 0; j < chunks.length; j++) {
                        var chunk = chunks[j].trim();
                        var eq = chunk.indexOf('=');
                        if (eq <= 0) {
                            continue;
                        }
                        var name = chunk.substring(0, eq).trim();
                        var value = chunk.substring(eq + 1).trim();
                        if (!name || attrNames[name.toLowerCase()]) {
                            continue;
                        }
                        if (!Object.prototype.hasOwnProperty.call(map, name)) {
                            orderedNames.push(name);
                        }
                        map[name] = value;
                    }
                }
            }

            ingest(firstStr);
            ingest(secondStr);

            var out = [];
            for (var k = 0; k < orderedNames.length; k++) {
                out.push(orderedNames[k] + "=" + map[orderedNames[k]]);
            }
            return out.join("\n");
        },

        resolveUserAgent: function (explicitUa) {
            if (explicitUa && typeof explicitUa === 'string' && explicitUa.trim().length > 0) {
                return explicitUa.trim();
            }
            try {
                if (typeof qtJsSystem !== "undefined" && qtJsSystem && qtJsSystem.defaultUserAgent) {
                    var sysUa = String(qtJsSystem.defaultUserAgent).trim();
                    if (sysUa.length > 0) {
                        return sysUa;
                    }
                }
            } catch (e) {}
            return DEFAULT_USER_AGENT;
        },

        getProxyUrl: function (targetUrl) {
            try {
                if (typeof qtJsNetworkProxyMgr !== "undefined" && qtJsNetworkProxyMgr && typeof qtJsNetworkProxyMgr.proxyForUrl === "function") {
                    var proxy = qtJsNetworkProxyMgr.proxyForUrl(targetUrl);
                    if (proxy && typeof proxy === 'string' && /^https?:\/\//i.test(proxy.trim())) {
                        return proxy.trim();
                    }
                }
            } catch (e) {}
            return "";
        },

        createTempTextFile: function (name, content) {
            try {
                if (typeof qtJsTools !== "undefined" && qtJsTools && typeof qtJsTools.createTmpFile === "function") {
                    var tmp = qtJsTools.createTmpFile(name);
                    if (tmp && typeof tmp.writeText === "function") {
                        tmp.writeText(String(content));
                        var tmpPath = typeof tmp.path === "function" ? tmp.path() : tmp.path;
                        if (tmpPath) {
                            return { handle: tmp, path: String(tmpPath) };
                        }
                    }
                }
            } catch (e) {
                console.log("FDM msParser: createTempTextFile failed (" + name + "): " + e);
            }
            return null;
        },

        parseDirectLinkFromOutput: function (output) {
            if (!output || typeof output !== 'string') {
                return null;
            }
            var lines = output.split(/\r?\n/);
            for (var i = lines.length - 1; i >= 0; i--) {
                var line = lines[i].trim();
                if (/^https?:\/\/\S+$/i.test(line)) {
                    return line;
                }
            }
            return null;
        },

        extractDirectLinkFromHtml: function (body, pageUrl) {
            if (!body || typeof body !== 'string') {
                return null;
            }
            var normalized = body.replace(/\\\//g, '/');
            var patterns = [
                /window\.open\(\s*["']((?:https?:\/\/(?:[a-z0-9-]+\.)*fuckingfast\.co)?\/dl\/[^"'\s<>]+)["']/i,
                /href\s*=\s*["']((?:https?:\/\/(?:[a-z0-9-]+\.)*fuckingfast\.co)?\/dl\/[^"'\s<>]+)["']/i,
                /(?:window\.)?location(?:\.href)?\s*=\s*["']((?:https?:\/\/(?:[a-z0-9-]+\.)*fuckingfast\.co)?\/dl\/[^"'\s<>]+)["']/i,
                /(https?:\/\/(?:[a-z0-9-]+\.)*fuckingfast\.co\/dl\/[^\s"'<>\\]+)/i
            ];

            for (var i = 0; i < patterns.length; i++) {
                var match = normalized.match(patterns[i]);
                if (match && match[1]) {
                    var direct = this.absolutizeUrl(match[1], pageUrl);
                    if (direct && /^https?:\/\//i.test(direct)) {
                        return direct;
                    }
                }
            }
            return null;
        },

        invokePythonResolver: function (cleanUrl, requestId, interactive, options) {
            var self = this;
            options = options || {};

            return new Promise(function (resolve, reject) {
                var args = [cleanUrl];
                var tmpHandles = [];

                if (options.userAgent) {
                    args.push("--user-agent", options.userAgent);
                }
                if (options.proxyUrl) {
                    args.push("--proxy", options.proxyUrl);
                }
                if (options.mode) {
                    args.push("--mode", options.mode);
                }

                var uniqueTag = String(requestId || 0) + "_" + String(Date.now()) + "_" + String(Math.floor(Math.random() * 100000));

                if (options.cookies) {
                    var cookiesTmp = self.createTempTextFile("ff_cookies_" + uniqueTag + ".txt", options.cookies);
                    if (cookiesTmp) {
                        tmpHandles.push(cookiesTmp.handle);
                        args.push("--cookies-file", cookiesTmp.path);
                    }
                }

                if (options.html) {
                    var htmlTmp = self.createTempTextFile("ff_page_" + uniqueTag + ".html", options.html);
                    if (htmlTmp) {
                        tmpHandles.push(htmlTmp.handle);
                        args.push("--html-file", htmlTmp.path);
                    } else if (options.mode === "page-only") {
                        reject("Cannot pass fetched HTML to Python (temporary file API unavailable)");
                        return;
                    }
                }

                launchPythonScript(requestId || 0, Boolean(interactive), "get_ff_link.py", args)
                    .then(function (result) {
                        tmpHandles.length = 0;
                        if (result && result.exitCode === 0) {
                            var directLink = self.parseDirectLinkFromOutput(result.output);
                            if (directLink) {
                                console.log("FDM msParser: Successfully extracted direct link via python: " + directLink.substring(0, 50) + "...");
                                resolve(directLink);
                                return;
                            }
                        }
                        var detail = (result && result.output) ? String(result.output).trim() : ("exit code " + (result ? result.exitCode : "unknown"));
                        console.log("FDM msParser: Python resolver failed (" + detail + ")");
                        reject("python resolver failed: " + detail);
                    })
                    .catch(function (err) {
                        tmpHandles.length = 0;
                        var msg = (err && err.error) ? err.error : String(err);
                        console.log("FDM msParser: launchPythonScript error: " + msg);
                        reject("launchPythonScript error: " + msg);
                    });
            });
        },

        extractFuckingFastDirectLink: function (fuckingFastUrl, requestId, interactive, cookiesStr, userAgent) {
            console.log("FDM msParser: extractFuckingFastDirectLink called with: " + fuckingFastUrl);

            var self = this;
            var cleanUrl = self.stripFragment(fuckingFastUrl);
            var effectiveCookies = cookiesStr || "";
            var effectiveUa = self.resolveUserAgent(userAgent);
            var proxyUrl = self.getProxyUrl(cleanUrl);

            // Phase 1: Python multi-strategy resolver (fast HTMX POST /f/<id>/go -> GET + direct HTML link + HTMX DOM/form POST)
            return self.invokePythonResolver(cleanUrl, requestId || 0, Boolean(interactive), {
                cookies: effectiveCookies,
                userAgent: effectiveUa,
                proxyUrl: proxyUrl,
                mode: "auto"
            }).catch(function (pythonErr) {
                console.log("FDM msParser: Phase 1 resolver failed (" + pythonErr + "), trying FDM downloadUrlAsUtf8Text fallback...");

                // Phase 2: Fallback via FDM's Qt network stack (direct HTML /dl/ extraction + HTMX DOM replay via Python)
                return downloadUrlAsUtf8Text(cleanUrl, effectiveCookies, [
                    { key: "User-Agent", value: effectiveUa },
                    { key: "Accept", value: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
                    { key: "Accept-Language", value: "en-US,en;q=0.9" }
                ], "")
                    .then(function (response) {
                        if (!response || !response.body) {
                            throw new Error("Empty response from fuckingfast.co");
                        }

                        var pageUrl = response.url ? self.stripFragment(String(response.url)) : cleanUrl;

                        // Phase 2a: Direct /dl/ link directly embedded in HTML (existing method)
                        var directFromHtml = self.extractDirectLinkFromHtml(response.body, pageUrl);
                        if (directFromHtml) {
                            console.log("FDM msParser: Extracted direct link from HTML fallback");
                            return directFromHtml;
                        }

                        // Phase 2b: Feed Qt-fetched HTML & merged cookies into Python HTMX DOM/form strategy
                        var responseCookies = self.serializeCookies(response.cookies);
                        var mergedCookies = self.mergeCookieStrings(effectiveCookies, responseCookies);

                        return self.invokePythonResolver(pageUrl, requestId || 0, Boolean(interactive), {
                            cookies: mergedCookies,
                            html: response.body,
                            userAgent: effectiveUa,
                            proxyUrl: proxyUrl,
                            mode: "page-only"
                        });
                    })
                    .catch(function (fallbackErr) {
                        var fbMsg = (fallbackErr && fallbackErr.error) ? fallbackErr.error
                            : (fallbackErr && fallbackErr.message) ? fallbackErr.message
                            : String(fallbackErr);
                        return Promise.reject(pythonErr + " | html fallback: " + fbMsg);
                    });
            });
        },

        getFileNameFromUrl: function (url) {
            try {
                if (!url || typeof url !== 'string') {
                    return "download";
                }

                var filename = "download";
                var hashIndex = url.indexOf('#');
                if (hashIndex !== -1) {
                    filename = url.substring(hashIndex + 1);
                } else {
                    // Try to extract from URL path
                    var pathMatch = url.match(/\/([^\/\?#]+)(?:\?|#|$)/);
                    if (pathMatch && pathMatch[1]) {
                        filename = pathMatch[1];
                    }
                }

                try {
                    filename = decodeURIComponent(filename);
                } catch (decodeError) {
                    // Use as-is if decode fails
                }

                // Clean filename
                filename = filename.replace(/[<>:"\/\\|?*]/g, '_');

                // Log the extracted filename for debugging
                console.log("FDM msParser: Extracted filename: " + filename);

                if (!filename || filename.length === 0) {
                    filename = "download";
                } else if (filename.length > 255) {
                    filename = filename.substring(0, 255);
                }

                return filename;
            } catch (e) {
                console.log("FDM msParser: Error in getFileNameFromUrl: " + e);
                return "download";
            }
        },

        getFileExtension: function (url) {
            try {
                if (!url || typeof url !== 'string') {
                    return null;
                }

                // Extract from hash part (filename after #)
                var hashIndex = url.indexOf('#');
                if (hashIndex !== -1) {
                    var filename = url.substring(hashIndex + 1);

                    // Handle multi-part files properly - look for the actual file extension
                    // e.g., "file.part1.rar" should return "rar", not "part1"
                    var extensionMatch = filename.match(/\.([a-zA-Z0-9]{1,10})$/);
                    if (extensionMatch) {
                        var ext = extensionMatch[1].toLowerCase();
                        console.log("FDM msParser: Detected file extension: " + ext + " from filename: " + filename);
                        return ext;
                    }

                    // Fallback: look for any extension pattern
                    var fallbackMatch = filename.match(/\.([a-zA-Z0-9]{1,10})(?:\.|$)/);
                    if (fallbackMatch) {
                        return fallbackMatch[1].toLowerCase();
                    }
                }

                // Fallback: try to extract from URL path
                var match = url.match(/\.([a-zA-Z0-9]{1,10})(?:\?|#|$)/);
                return match ? match[1].toLowerCase() : null;
            } catch (e) {
                console.log("FDM msParser: Error getting file extension: " + e);
                return null;
            }
        }
    };

    return new MsParser();
}());

// Export the parser
msParser = msParser;
