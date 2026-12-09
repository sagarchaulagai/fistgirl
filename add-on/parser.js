var msBatchVideoParser = (function()
{
    var DEFAULT_USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125.0.0.0 Safari/537.36";
    var MAX_PLAYLIST_LINKS = 1000;

    function MsBatchVideoParser()
    {
    }

    MsBatchVideoParser.prototype = {

        parse: function (obj)
        {
            var url = String(obj.url);
            console.log("FDM Plugin: Starting parse for URL: " + url);

            var cookiesStr = this.serializeCookies(obj.cookies);
            var userAgent = this.resolveUserAgent(obj.userAgent);

            if (this.isPasteUrl(url)) {
                return this.parsePasteUrl(url, cookiesStr, null, null, url);
            }

            if (this.isGamePageUrl(url)) {
                return this.parseGamePageUrl(url, cookiesStr, userAgent);
            }

            return Promise.reject({ error: "Unsupported FitGirl URL: " + url, isParseError: true });
        },

        parsePasteUrl: function (pasteUrl, cookiesStr, preferredTitle, thumbnails, webpageUrl)
        {
            var self = this;
            return downloadUrlAsUtf8Text(pasteUrl, cookiesStr || "", [{ key: "X-Requested-With", value: "JSONHttpRequest" }], "")
                .then(function (response) {
                    return self.parseContent(pasteUrl, response, preferredTitle, thumbnails, webpageUrl || pasteUrl);
                });
        },

        parseGamePageUrl: function (gameUrl, cookiesStr, userAgent)
        {
            var self = this;
            console.log("FDM Plugin: Fetching FitGirl game page: " + gameUrl);

            return downloadUrlAsUtf8Text(gameUrl, cookiesStr || "", [
                { key: "User-Agent", value: userAgent },
                { key: "Accept", value: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
                { key: "Accept-Language", value: "en-US,en;q=0.9" }
            ], "")
                .then(function (response) {
                    return self.parseGamePageContent(gameUrl, response);
                });
        },

        parseGamePageContent: function (originalUrl, response)
        {
            var self = this;
            return new Promise(function (resolve, reject) {
                try {
                    if (!response || !response.body) {
                        reject({ error: "Empty response from FitGirl game page.", isParseError: false });
                        return;
                    }

                    var body = String(response.body);
                    var pageTitle = self.extractPageTitle(body);
                    var thumbnails = self.extractPageThumbnails(body);
                    var articleHtml = self.extractArticleHtml(body);

                    // 1. Direct fuckingfast.co links embedded in the game page (inline spoiler or single-file link)
                    var playlist = self.buildPlaylistFromText(articleHtml, originalUrl, pageTitle, thumbnails);
                    if (playlist) {
                        console.log("FDM Plugin: Extracted " + playlist.entries.length + " FuckingFast link(s) directly from game page");
                        resolve(playlist);
                        return;
                    }

                    // 2. Fallback: find the "Filehoster: FuckingFast" paste.fitgirl-repacks.site link and decrypt it
                    var pasteUrl = self.extractFuckingFastPasteUrl(articleHtml);
                    if (pasteUrl) {
                        console.log("FDM Plugin: No inline FuckingFast links found; falling back to FuckingFast paste: " + pasteUrl.substring(0, 60) + "...");
                        self.parsePasteUrl(pasteUrl, "", pageTitle, thumbnails, originalUrl)
                            .then(resolve)
                            .catch(reject);
                        return;
                    }

                    reject({ error: "No FuckingFast download links found on this FitGirl page.", isParseError: true });
                } catch (e) {
                    reject({ error: e.message || String(e), isParseError: true });
                }
            });
        },

        parseContent: function (originalUrl, response, preferredTitle, thumbnails, webpageUrl)
        {
            var self = this;
            return new Promise(function(resolve, reject)
            {
                try
                {
                    var json;
                    try {
                        json = JSON.parse(response.body);
                    } catch (e) {
                        console.log("FDM Plugin: Failed to parse JSON: " + e);
                        reject({ error: "Invalid JSON from server", isParseError: false });
                        return;
                    }

                    var parts = self.splitUrl(originalUrl);
                    if (!parts.pasteId || !parts.key) {
                        console.log("FDM Plugin: Invalid URL - missing pasteId or key");
                        reject({ error: "Invalid FitGirl paste URL (missing id or key).", isParseError: true });
                        return;
                    }

                    console.log("FDM Plugin: Starting decryption process...");
                    self.decryptPaste(json, parts.key)
                        .then(function (plaintext) {
                            // Safety check for response size
                            if (plaintext.length > 1000000) { // 1MB limit
                                console.log("FDM Plugin: Warning - Large response detected (" + plaintext.length + " chars), truncating");
                            }

                            var playlist = self.buildPlaylistFromText(plaintext, webpageUrl || originalUrl, preferredTitle, thumbnails);
                            if (playlist) {
                                resolve(playlist);
                            } else {
                                reject({ error: "No valid FuckingFast links found in decrypted paste.", isParseError: true });
                            }
                        })
                        .catch(function (e) {
                            console.log("FDM Plugin: Decryption failed: " + e);
                            reject({ error: "Failed to decrypt paste via API: " + e, isParseError: false });
                        });
                }
                catch (e)
                {
                    reject({error: e.message, isParseError: true});
                }
            });
        },

        buildPlaylistFromText: function (text, webpageUrl, preferredTitle, thumbnails)
        {
            if (!text || typeof text !== 'string') {
                return null;
            }

            var regex = /https?:\/\/(?:[a-z0-9-]+\.)*fuckingfast\.co\/[^\s"'<>]+/gi;
            var matches = text.match(regex);
            console.log("FDM Plugin: Found " + (matches ? matches.length : 0) + " potential links");

            if (!matches || matches.length === 0) {
                return null;
            }

            var entries = [];
            var seenLinks = {};
            var validLinkCount = 0;

            // Process links synchronously - no need to extract direct links here
            // The individual msParser will handle the direct link extraction
            for (var i = 0; i < matches.length && validLinkCount < MAX_PLAYLIST_LINKS; i++) {
                var link = this.normalizeExtractedLink(matches[i]);
                console.log("FDM Plugin: Processing link " + (i + 1) + "/" + matches.length + ": " + link.substring(0, 50) + "...");

                if (this.isValidUrl(link)) {
                    var dedupKey = this.dedupKeyForLink(link);
                    if (seenLinks[dedupKey]) {
                        console.log("FDM Plugin: Skipping duplicate URL: " + link);
                        continue;
                    }
                    seenLinks[dedupKey] = true;

                    var title = this.getFileNameFromUrl(link);
                    if (!title || title.length === 0) {
                        title = "download_" + (validLinkCount + 1);
                    }

                    // Return the fuckingfast.co URL directly - msParser will handle the direct link extraction
                    var entry = {
                        _type: "url",
                        url: link,  // This is the fuckingfast.co URL, not the direct download
                        title: title
                    };

                    entries.push(entry);
                    validLinkCount++;
                    console.log("FDM Plugin: Added entry for: " + title);
                } else {
                    console.log("FDM Plugin: Skipping invalid URL: " + link);
                }
            }

            console.log("FDM Plugin: Finished processing all links, found " + entries.length + " valid entries");

            if (entries.length === 0) {
                return null;
            }

            var gameTitle = preferredTitle || this.extractGameTitle(entries[0].url) || "FitGirl Download";
            var playlist = {
                _type: "playlist",
                title: gameTitle,
                webpage_url: webpageUrl,
                entries: entries,
                id: "fitgirl-" + Date.now()
            };

            if (thumbnails && thumbnails.length > 0) {
                playlist.thumbnails = thumbnails;
            }

            return playlist;
        },

        isPasteUrl: function (url)
        {
            return /^https?:\/\/paste\.fitgirl-repacks\.site\/\?/i.test(url);
        },

        isGamePageUrl: function (url)
        {
            if (!/^https?:\/\/(?:www\.)?fitgirl-repacks\.site\/[^\/?#]+(?:\/)?(?:[?#].*)?$/i.test(url)) {
                return false;
            }
            var pathMatch = url.match(/^https?:\/\/(?:www\.)?fitgirl-repacks\.site\/([^?#]+)/i);
            if (!pathMatch || !pathMatch[1]) {
                return false;
            }
            var cleanPath = pathMatch[1].replace(/\/+$/, '').toLowerCase();
            if (!cleanPath) {
                return false;
            }
            // Exclude non-game site routes and WordPress paths
            if (/^(?:page|category|tag|author|feed|comments|wp-content|wp-includes|wp-admin|wp-json|wp-login\.php|xmlrpc\.php|all-my-repacks-a-z|popular-repacks|popular-repacks-of-the-year|faq|repacks-troubleshooting|donations|contact|updates-list|upcoming-repacks)(?:\/|$)/i.test(cleanPath)) {
                return false;
            }
            // Exclude direct file/asset URLs
            if (/\.(?:torrent|jpe?g|png|gif|webp|svg|ico|css|js|xml|json|zip|rar|7z|exe|msi|pdf|txt|php)$/i.test(cleanPath)) {
                return false;
            }
            return true;
        },

        isSupportedSource: function(url)
        {
            return this.isPasteUrl(url) || this.isGamePageUrl(url);
        },

        supportedSourceCheckPriority: function()
        {
            return 0x7FFFFFFF;
        },

        isPossiblySupportedSource: function(obj)
        {
            return false;
        },

        minIntevalBetweenQueryInfoDownloads: function()
        {
            return 300;
        },

        // Helper methods
        serializeCookies: function (cookies) {
            if (Array.isArray(cookies)) {
                return cookies.map(function(c) { return c.name + "=" + c.value; }).join("\n");
            }
            if (typeof cookies === "string") {
                return cookies;
            }
            return "";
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

        decodeHtmlEntities: function (text) {
            if (!text || typeof text !== 'string') {
                return "";
            }
            var named = {
                amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " ",
                ndash: "\u2013", mdash: "\u2014", lsquo: "\u2018", rsquo: "\u2019",
                ldquo: "\u201C", rdquo: "\u201D"
            };
            return text.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, function (full, entity) {
                if (entity.charAt(0) === '#') {
                    var code = entity.charAt(1).toLowerCase() === 'x'
                        ? parseInt(entity.slice(2), 16)
                        : parseInt(entity.slice(1), 10);
                    if (!isNaN(code) && code > 0) {
                        if (code <= 0xFFFF) {
                            return String.fromCharCode(code);
                        }
                        var cp = code - 0x10000;
                        return String.fromCharCode(0xD800 + (cp >> 10), 0xDC00 + (cp & 0x3FF));
                    }
                    return full;
                }
                var mapped = named[entity.toLowerCase()];
                return mapped !== undefined ? mapped : full;
            });
        },

        extractArticleHtml: function (html) {
            if (!html || typeof html !== 'string') {
                return "";
            }
            var startIdx = html.search(/class=["'][^"']*\bentry-content\b[^"']*["']/i);
            if (startIdx === -1) {
                startIdx = html.search(/<article\b/i);
            }
            var slice = startIdx !== -1 ? html.substring(startIdx) : html;
            var endIdx = slice.search(/<\/article>/i);
            var commentsIdx = slice.search(/id=["']comments["']/i);
            if (commentsIdx !== -1 && (endIdx === -1 || commentsIdx < endIdx)) {
                endIdx = commentsIdx;
            }
            return endIdx !== -1 ? slice.substring(0, endIdx) : slice;
        },

        extractPageTitle: function (html) {
            if (!html || typeof html !== 'string') {
                return null;
            }
            var titleMatch = html.match(/<h1[^>]*class=["'][^"']*\bentry-title\b[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i);
            var rawTitle = titleMatch ? titleMatch[1] : null;
            var fromHeadTitle = false;
            if (!rawTitle) {
                var headTitle = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
                if (headTitle) {
                    rawTitle = headTitle[1];
                    fromHeadTitle = true;
                }
            }
            if (!rawTitle) {
                return null;
            }
            var clean = this.decodeHtmlEntities(rawTitle.replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
            if (fromHeadTitle) {
                clean = clean.replace(/\s*[\u2013\u2014|-]\s*FitGirl\s+Repacks.*$/i, '').trim();
            }
            return clean.length > 0 ? clean : null;
        },

        extractPageThumbnails: function (html) {
            if (!html || typeof html !== 'string') {
                return null;
            }
            var m = html.match(/<meta[^>]+property=["']og:image["'][^>]+content=["'](https?:\/\/[^"']+)["']/i)
                || html.match(/<meta[^>]+content=["'](https?:\/\/[^"']+)["'][^>]+property=["']og:image["']/i);
            if (m && m[1]) {
                return [{ url: this.decodeHtmlEntities(m[1]).trim() }];
            }
            return null;
        },

        extractFuckingFastPasteUrl: function (articleHtml) {
            if (!articleHtml || typeof articleHtml !== 'string') {
                return null;
            }
            var anchorRegex = /<a\b[^>]*href=["'](https?:\/\/paste\.fitgirl-repacks\.site\/\?[^"'<>]+)["'][^>]*>([\s\S]*?)<\/a>/gi;
            var match;
            while ((match = anchorRegex.exec(articleHtml)) !== null) {
                var href = this.decodeHtmlEntities(match[1]).trim();
                var linkText = this.decodeHtmlEntities(match[2].replace(/<[^>]+>/g, ' '));
                if (/fuckingfast/i.test(linkText)) {
                    return href;
                }
            }
            return null;
        },

        splitUrl: function (url) {
            console.log("FDM Plugin: splitUrl called with: " + url);
            var pasteId = null, key = null;
            try {
                var hashIndex = url.indexOf("#");
                if (hashIndex !== -1) {
                    key = url.substring(hashIndex + 1);
                    console.log("FDM Plugin: Found key in hash: " + key.substring(0, 10) + "...");
                }
                var m1 = url.match(/[?&]pasteid=([a-f0-9]+)/);
                var m2 = url.match(/[?&]([a-f0-9]{16,32})/);
                if (m1) {
                    pasteId = m1[1];
                    console.log("FDM Plugin: Found pasteId via pasteid param: " + pasteId);
                } else if (m2) {
                    pasteId = m2[1];
                    console.log("FDM Plugin: Found pasteId via direct param: " + pasteId);
                }
            } catch (e) {
                console.log("FDM Plugin: Error in splitUrl: " + e);
            }
            console.log("FDM Plugin: splitUrl result - pasteId: " + pasteId + ", key: " + (key ? "[present]" : "[missing]"));
            return { pasteId: pasteId, key: key };
        },

        decryptPaste: function (json, key) {
            var apiUrl = "https://privatebin-decrypt-api-kappa.vercel.app/api/decrypt";

            return new Promise(function (resolve, reject) {
                // Extract the required data from the json response
                var data = json.adata && json.adata[0] ? json.adata[0] : null;
                var cipherMessage = json.ct || "";
                
                if (!data || !cipherMessage) {
                    reject("Invalid paste data structure");
                    return;
                }

                // Prepare payload in the format expected by Vercel API
                var payload = JSON.stringify({
                    key: key,
                    data: [data, "markdown", 0, 0],
                    cipherMessage: cipherMessage
                });

                console.log("FDM Plugin: Calling Vercel decryption API...");
                downloadUrlAsUtf8Text(apiUrl, "", [
                    { key: "Content-Type", value: "application/json" }
                ], payload)
                    .then(function (response) {
                        try {
                            if (!response || !response.body) {
                                reject("Empty response from decryption API");
                                return;
                            }

                            console.log("FDM Plugin: Decryption API response length: " + response.body.length);
                            var respJson = JSON.parse(response.body);
                            
                            if (respJson.success && respJson.decryptedText) {
                                console.log("FDM Plugin: Successfully decrypted content");
                                resolve(respJson.decryptedText);
                            } else if (respJson.error) {
                                reject("API error: " + respJson.error);
                            } else {
                                reject("API did not return decrypted text or success flag");
                            }
                        } catch (e) {
                            console.log("FDM Plugin: Failed to parse API response: " + e);
                            reject("Failed to parse API response: " + e);
                        }
                    })
                    .catch(function (err) {
                        console.log("FDM Plugin: Error calling decryption API: " + err);
                        reject("Error calling decryption API: " + err);
                    });
            });
        },

        normalizeExtractedLink: function (rawLink) {
            if (!rawLink || typeof rawLink !== 'string') {
                return "";
            }
            var link = this.decodeHtmlEntities(rawLink).trim();
            while (link.length > 0) {
                var last = link.charAt(link.length - 1);
                if (last === ',' || last === ';') {
                    link = link.slice(0, -1);
                } else if (last === ')' && (link.split('(').length - 1) < (link.split(')').length - 1)) {
                    link = link.slice(0, -1);
                } else if (last === ']' && (link.split('[').length - 1) < (link.split(']').length - 1)) {
                    link = link.slice(0, -1);
                } else {
                    break;
                }
            }
            return link;
        },

        dedupKeyForLink: function (link) {
            var hashIndex = link.indexOf('#');
            var withoutHash = hashIndex === -1 ? link : link.substring(0, hashIndex);
            return withoutHash.replace(/\/+$/, '').toLowerCase();
        },

        extractFuckingFastDirectLink: function (fuckingFastUrl, requestId, interactive, cookiesStr, userAgent) {
            console.log("FDM Plugin: extractFuckingFastDirectLink called with: " + fuckingFastUrl);

            if (typeof msParser !== "undefined" && msParser && typeof msParser.extractFuckingFastDirectLink === "function") {
                return msParser.extractFuckingFastDirectLink(fuckingFastUrl, requestId || 0, interactive || false, cookiesStr || "", userAgent || "");
            }

            return new Promise(function (resolve, reject) {
                var cleanUrl = fuckingFastUrl.indexOf('#') === -1 ? fuckingFastUrl : fuckingFastUrl.substring(0, fuckingFastUrl.indexOf('#'));
                launchPythonScript(requestId || 0, interactive || false, "get_ff_link.py", [cleanUrl])
                    .then(function(result) {
                        if (result && result.exitCode === 0 && result.output) {
                            var directLink = result.output.trim();
                            if (/^https?:\/\/\S+$/i.test(directLink)) {
                                console.log("FDM Plugin: Successfully extracted direct link via python: " + directLink.substring(0, 50) + "...");
                                resolve(directLink);
                                return;
                            }
                        }
                        console.log("FDM Plugin: Python script failed with exit code " + (result ? result.exitCode : "unknown") + ", output: " + (result ? result.output : ""));
                        reject("Failed to extract direct link from fuckingfast.co: python script failed");
                    })
                    .catch(function(err) {
                        console.log("FDM Plugin: launchPythonScript error: " + err);
                        reject("launchPythonScript error: " + err);
                    });
            });
        },

        isValidUrl: function (url) {
            try {
                if (!url || typeof url !== 'string' || url.length === 0) {
                    return false;
                }

                if (!url.match(/^https?:\/\//i)) {
                    return false;
                }

                if (!url.match(/^https?:\/\/[^\s\/$.?#].[^\s]*$/i)) {
                    return false;
                }

                if (!url.match(/^https?:\/\/(?:[a-z0-9-]+\.)*fuckingfast\.co\/.+/i) || url.match(/\/dl\//i)) {
                    return false;
                }

                return true;
            } catch (e) {
                console.log("FDM Plugin: URL validation error: " + e);
                return false;
            }
        },

        extractGameTitle: function (url) {
            try {
                if (!url || typeof url !== 'string') {
                    return "FitGirl Download";
                }

                // Extract from hash part (filename after #)
                var hashIndex = url.indexOf('#');
                if (hashIndex !== -1) {
                    var filename = url.substring(hashIndex + 1);
                    
                    // Remove the fitgirl-repacks.site part and file extensions
                    filename = filename.replace(/_--_fitgirl-repacks\.site_--_.*$/, '');
                    
                    // Replace underscores with spaces and clean up
                    var gameTitle = filename.replace(/_/g, ' ');
                    
                    // Remove common patterns like version numbers, part numbers
                    gameTitle = gameTitle.replace(/\s+v?\d+(\.\d+)*\s*$/i, ''); // Remove version numbers
                    gameTitle = gameTitle.replace(/\s+part\d+.*$/i, ''); // Remove part numbers
                    gameTitle = gameTitle.replace(/\s+\d+\s*$/, ''); // Remove trailing numbers
                    
                    // Trim and capitalize first letter of each word
                    gameTitle = gameTitle.trim();
                    if (gameTitle.length > 0) {
                        gameTitle = gameTitle.replace(/\b\w/g, function(l) { return l.toUpperCase(); });
                        return gameTitle;
                    }
                }

                return "FitGirl Download";
            } catch (e) {
                console.log("FDM Plugin: Error in extractGameTitle: " + e);
                return "FitGirl Download";
            }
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
                    var pathMatch = url.match(/\/([^\/\?#]+)(?:\?|#|$)/);
                    if (pathMatch && pathMatch[1]) {
                        filename = pathMatch[1];
                    } else {
                        filename = "download";
                    }
                }

                try {
                    filename = decodeURIComponent(filename);
                } catch (decodeError) {
                    // Use as-is if decode fails
                }

                filename = filename.replace(/[<>:"\/\\|?*]/g, '_');

                if (!filename || filename.length === 0) {
                    filename = "download";
                } else if (filename.length > 255) {
                    filename = filename.substring(0, 255);
                }

                return filename;
            } catch (e) {
                console.log("FDM Plugin: Error in getFileNameFromUrl: " + e);
                return "download";
            }
        }
    };

    return new MsBatchVideoParser();
}());

// Export the parser
msBatchVideoParser = msBatchVideoParser;
