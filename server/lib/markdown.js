/**
 * Member-written Markdown → the sanitized HTML stored next to it (posts,
 * comments, deliverables, tasks), and slugs for titles and tags. Used by
 * server.js and by jobs that create the same records (server/cron/tally.js).
 */
const { marked } = require('marked');
const DOMPurify = require('isomorphic-dompurify');

// Process MediaWiki-style [[wiki links]] before markdown parsing
function processWikiLinks(markdown) {
  // Match [[Link Title]] or [[Link Title|Display Text]]
  const wikiLinkRegex = /\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;

  return markdown.replace(wikiLinkRegex, (match, title, displayText) => {
    const linkTitle = title.trim();
    const linkDisplay = (displayText || title).trim();
    // Create a special wiki link element that the frontend will process
    // Using data attributes to store the link info
    return `<a href="#" class="wiki-link" data-wiki-title="${linkTitle.replace(/"/g, '&quot;')}">${linkDisplay}</a>`;
  });
}

// Generate a URL-friendly slug from text (for heading anchors)
function slugify(text) {
  return text
    .toLowerCase()
    .replace(/[^\w\s-]/g, '') // Remove non-word chars (except spaces and hyphens)
    .replace(/\s+/g, '-')      // Replace spaces with hyphens
    .replace(/--+/g, '-')      // Replace multiple hyphens with single
    .replace(/^-+|-+$/g, '');  // Trim hyphens from start/end
}

/**
 * Embeddable video URL → responsive iframe HTML (or null). Used for the
 * ![](url) image syntax AND for plain links on their own: a paragraph that
 * links to a YouTube video or a Facebook reel/video gets the player appended
 * under it, so extension-made posts ("Check out: <link>") show the video.
 */
function videoEmbedHtml(url) {
  if (!url) return null;
  const yt = url.match(/(?:youtube\.com\/(?:watch\?(?:.*&)?v=|shorts\/|embed\/)|youtu\.be\/)([a-zA-Z0-9_-]{6,})/);
  if (yt) {
    const portrait = /youtube\.com\/shorts\//.test(url);
    return `<div class="embed-video${portrait ? ' embed-portrait' : ''}"><iframe src="https://www.youtube.com/embed/${yt[1]}" frameborder="0" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share" allowfullscreen loading="lazy"></iframe></div>`;
  }
  const fb = url.match(/^https?:\/\/(?:www\.|m\.|web\.)?facebook\.com\/(?:reel\/\d+|share\/r\/[A-Za-z0-9_-]+|watch\/?\?(?:.*&)?v=\d+|[^/?#]+\/videos\/(?:[^/?#]+\/)?\d+|video\.php\?v=\d+)/)
    || url.match(/^https?:\/\/fb\.watch\/[A-Za-z0-9_-]+\/?$/);
  if (fb) {
    const canonical = url.replace(/^https?:\/\/(?:m\.|web\.)?facebook\.com/, 'https://www.facebook.com').split('#')[0];
    const portrait = /\/reel\/|\/share\/r\//.test(canonical);
    const src = `https://www.facebook.com/plugins/video.php?href=${encodeURIComponent(canonical)}&show_text=false&width=${portrait ? 360 : 560}`;
    return `<div class="embed-video embed-facebook${portrait ? ' embed-portrait' : ''}"><iframe src="${src}" frameborder="0" scrolling="no" allow="autoplay; clipboard-write; encrypted-media; picture-in-picture; web-share" allowfullscreen loading="lazy"></iframe></div>`;
  }
  return null;
}

// Markdown to HTML with sanitization and clickable links
function markdownToHtml(markdown) {
  // First, process wiki links before markdown parsing
  const processedMarkdown = processWikiLinks(markdown);

  // Configure marked to add target="_blank" to all links
  marked.setOptions({
    renderer: new marked.Renderer(),
    breaks: true,
    gfm: true
  });

  const renderer = new marked.Renderer();

  // Custom heading renderer to add id attributes for anchor links
  renderer.heading = function(text, level) {
    const slug = slugify(text);
    return `<h${level} id="${slug}">${text}</h${level}>`;
  };

  // Custom link renderer - check if it's an internal anchor link
  renderer.link = function(href, title, text) {
    // If it's an anchor link (starts with #), don't add target="_blank"
    if (href && href.startsWith('#')) {
      return `<a href="${href}" class="anchor-link"${title ? ` title="${title}"` : ''}>${text}</a>`;
    }
    return `<a href="${href}" target="_blank" rel="noopener noreferrer"${title ? ` title="${title}"` : ''}>${text}</a>`;
  };

  // Custom image renderer to handle Google Drive videos
  renderer.image = function(href, title, text) {
    // Check if this is a Google Drive link
    const driveMatch = href.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/);
    if (driveMatch) {
      const fileId = driveMatch[1];
      // Convert to embedded iframe for Google Drive video
      return `<iframe src="https://drive.google.com/file/d/${fileId}/preview" width="640" height="480" frameborder="0" allowfullscreen></iframe>`;
    }

    // YouTube / Facebook reels and videos
    const embed = videoEmbedHtml(href);
    if (embed) return embed;

    // Regular image
    return `<img src="${href}" alt="${text}"${title ? ` title="${title}"` : ''} />`;
  };

  // A paragraph with a *bare* video link (the visible text is the URL itself —
  // how autolinks and the Chrome extension write them) gets the player appended
  // after it; the link stays, so mobile / email / TTS still have something to
  // show. A link with its own text, e.g. [watch this reel](url), is the opt-out:
  // it renders as a plain link (useful when Facebook refuses to embed the video).
  // ![](url) always embeds.
  renderer.paragraph = function(text) {
    const embeds = [];
    const seen = new Set();
    const re = /<a\s[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g;
    const norm = u => u.replace(/&amp;/g, '&').replace(/^https?:\/\/(www\.)?/, '').replace(/\/+$/, '').trim();
    let m;
    while ((m = re.exec(text)) && embeds.length < 3) {
      const href = m[1].replace(/&amp;/g, '&');
      const label = m[2].replace(/<[^>]+>/g, '');
      if (norm(label) !== norm(href)) continue; // named link → no player
      if (seen.has(href)) continue;
      seen.add(href);
      const embed = videoEmbedHtml(href);
      if (embed) embeds.push(embed);
    }
    return `<p>${text}</p>\n${embeds.join('\n')}`;
  };

  const html = marked.parse(processedMarkdown, { renderer });
  return DOMPurify.sanitize(html, {
    ADD_TAGS: ['iframe'],
    ADD_ATTR: ['target', 'frameborder', 'allowfullscreen', 'allow', 'scrolling', 'loading', 'rel', 'data-wiki-title'],
    ALLOWED_TAGS: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'p', 'a', 'ul', 'ol', 'li',
                   'blockquote', 'code', 'pre', 'img', 'strong', 'em', 'br', 'hr',
                   'table', 'thead', 'tbody', 'tr', 'td', 'th', 'iframe', 'div'],
    ALLOWED_ATTR: ['href', 'src', 'alt', 'title', 'class', 'id', 'target', 'rel',
                    'width', 'height', 'frameborder', 'allowfullscreen', 'allow', 'scrolling', 'loading', 'data-wiki-title',
                    'start'] // <ol start>: a list keeps the number the member typed
  });
}

// Generate slug from title
function generateSlug(title) {
  return title
    .toLowerCase()
    .replace(/[^\w\s-]/g, '')
    .replace(/\s+/g, '-')
    .substring(0, 100);
}

module.exports = { markdownToHtml, generateSlug };
