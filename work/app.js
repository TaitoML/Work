/* ═══════════════════════════════════════════════════════
   LUMINA READER — Modern PDF Ebook Reader Application
   ═══════════════════════════════════════════════════════ */

// ─── PDF.js Setup ───
const pdfjsLib = await import('https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/pdf.min.mjs');
pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/4.4.168/pdf.worker.min.mjs';

// ─── State ───
const state = {
    pdf: null,
    totalPages: 0,
    fileName: '',
    fileSize: 0,
    currentPage: 1,
    fontSize: 18,
    lineHeight: 1.8,
    zoom: 100,
    fontFamily: "'Literata', serif",
    theme: 'light',
    scrollPosition: 0,
    renderedPages: new Map(), // page number -> rendered content
    pageElements: [],         // DOM page elements
    isRendering: false,
    anchorData: null,
};

// ─── Storage Keys ───
const STORAGE_KEY = 'lumina-reader-state';
const RECENT_KEY = 'lumina-reader-recent';

// ─── DOM Elements ───
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => document.querySelectorAll(sel);

const dom = {
    uploadScreen: $('#upload-screen'),
    readerScreen: $('#reader-screen'),
    dropZone: $('#drop-zone'),
    fileInput: $('#file-input'),
    recentFiles: $('#recent-files'),
    recentList: $('#recent-list'),
    uploadProgress: $('#upload-progress'),
    progressFilename: $('#progress-filename'),
    progressPercent: $('#progress-percent'),
    progressFill: $('#progress-fill'),
    progressStatus: $('#progress-status'),
    readerHeader: $('#reader-header'),
    readerTitle: $('#reader-title'),
    readerContent: $('#reader-content'),
    readingContainer: $('#reading-container'),
    pagesWrapper: $('#pages-wrapper'),
    readerFooter: $('#reader-footer'),
    settingsPanel: $('#settings-panel'),
    settingsOverlay: $('#settings-overlay'),
    loadingOverlay: $('#loading-overlay'),
    loadingDetail: $('#loading-detail'),
    // Controls
    btnBack: $('#btn-back'),
    btnSettings: $('#btn-settings'),
    btnCloseSettings: $('#btn-close-settings'),
    btnTheme: $('#btn-theme'),
    btnPrev: $('#btn-prev-page'),
    btnNext: $('#btn-next-page'),
    fontSizeSlider: $('#font-size-slider'),
    fontSizeValue: $('#font-size-value'),
    btnFontDecrease: $('#btn-font-decrease'),
    btnFontIncrease: $('#btn-font-increase'),
    // Quick header font controls
    btnQuickFontDecrease: $('#btn-quick-font-decrease'),
    btnQuickFontIncrease: $('#btn-quick-font-increase'),
    quickFontSizeDisplay: $('#quick-font-size-display'),
    // Toast
    fontSizeToast: $('#font-size-toast'),
    toastSizeValue: $('#toast-size-value'),
    toastBarFill: $('#toast-bar-fill'),
    lineSpacingSlider: $('#line-spacing-slider'),
    lineSpacingValue: $('#line-spacing-value'),
    btnSpacingDecrease: $('#btn-spacing-decrease'),
    btnSpacingIncrease: $('#btn-spacing-increase'),
    zoomSlider: $('#zoom-slider'),
    zoomValue: $('#zoom-value'),
    btnZoomOut: $('#btn-zoom-out'),
    btnZoomIn: $('#btn-zoom-in'),
    pageSlider: $('#page-slider'),
    pageIndicator: $('#page-indicator'),
    percentIndicator: $('#percent-indicator'),
};

// ═══════════════════════════════════════════
// ─── Reading Position Anchor System ───
// ═══════════════════════════════════════════

function captureAnchor() {
    const container = dom.readerContent;
    const containerRect = container.getBoundingClientRect();
    // Anchor point at ~35% from top of the viewport (natural reading position)
    const anchorY = containerRect.top + containerRect.height * 0.35;
    const centerX = containerRect.left + containerRect.width / 2;

    const pageBlocks = dom.pagesWrapper.querySelectorAll('.page-block');
    let bestNode = null;
    let bestRect = null;
    let bestDistance = Infinity;
    let bestOffset = 0;

    for (const block of pageBlocks) {
        // Quick bounds check: skip pages not near viewport
        const blockRect = block.getBoundingClientRect();
        if (blockRect.bottom < containerRect.top - 100 || blockRect.top > containerRect.bottom + 100) continue;

        const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, null);
        let textNode;
        while ((textNode = walker.nextNode())) {
            if (textNode.textContent.trim().length === 0) continue;
            const range = document.createRange();
            range.selectNodeContents(textNode);
            const rects = range.getClientRects();
            for (let i = 0; i < rects.length; i++) {
                const rect = rects[i];
                // Only consider rects that are actually visible
                if (rect.height === 0 || rect.width === 0) continue;
                const dist = Math.abs(rect.top + rect.height / 2 - anchorY);
                if (dist < bestDistance) {
                    bestDistance = dist;
                    bestNode = textNode;
                    bestRect = rect;
                    // Estimate character offset for more precise anchoring
                    const charRatio = Math.max(0, Math.min(1, (centerX - rect.left) / rect.width));
                    bestOffset = Math.floor(charRatio * textNode.textContent.length);
                }
            }
        }
    }

    if (!bestNode) {
        // Fallback: save scroll ratio
        return {
            type: 'ratio',
            ratio: container.scrollTop / Math.max(1, container.scrollHeight - container.clientHeight),
        };
    }

    // Store the pixel offset from the anchor point to the found text rect
    const pixelOffset = bestRect.top + bestRect.height / 2 - anchorY;

    return {
        type: 'text',
        text: bestNode.textContent.substring(Math.max(0, bestOffset - 40), bestOffset + 40),
        fullText: bestNode.textContent,
        offset: bestOffset,
        parentTag: bestNode.parentElement?.tagName,
        pageIndex: Array.from(pageBlocks).indexOf(bestNode.closest('.page-block')),
        pixelOffset,
        ratio: container.scrollTop / Math.max(1, container.scrollHeight - container.clientHeight),
    };
}

function restoreAnchor(anchor) {
    if (!anchor) return;
    const container = dom.readerContent;

    if (anchor.type === 'ratio') {
        requestAnimationFrame(() => {
            const maxScroll = container.scrollHeight - container.clientHeight;
            container.scrollTop = anchor.ratio * maxScroll;
        });
        return;
    }

    // Use double-rAF to ensure layout has recomputed after font/zoom change
    requestAnimationFrame(() => {
        requestAnimationFrame(() => {
            const pageBlocks = dom.pagesWrapper.querySelectorAll('.page-block');
            let bestNode = null;
            let bestScore = -1;

            // Find the same text node by content matching
            for (const block of pageBlocks) {
                const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT, null);
                let textNode;
                while ((textNode = walker.nextNode())) {
                    if (textNode.textContent.trim().length === 0) continue;
                    let score = 0;

                    // Exact full-text match is strongest
                    if (textNode.textContent === anchor.fullText) {
                        score += 100;
                    } else if (anchor.text && textNode.textContent.includes(anchor.text)) {
                        score += 60;
                    } else if (anchor.text) {
                        // Try matching middle portion of the captured text
                        const mid = anchor.text.substring(10, Math.min(40, anchor.text.length));
                        if (mid.length > 5 && textNode.textContent.includes(mid)) score += 30;
                    }

                    // Bonus for matching parent tag
                    if (textNode.parentElement?.tagName === anchor.parentTag) score += 5;

                    // Bonus for being on the same page
                    const pIdx = Array.from(pageBlocks).indexOf(textNode.closest('.page-block'));
                    if (pIdx === anchor.pageIndex) score += 10;

                    if (score > bestScore) {
                        bestScore = score;
                        bestNode = textNode;
                    }
                }
            }

            if (bestNode && bestScore > 0) {
                const range = document.createRange();
                range.selectNodeContents(bestNode);
                const rects = range.getClientRects();
                if (rects.length > 0) {
                    const targetRect = rects[0];
                    const containerRect = container.getBoundingClientRect();
                    // Calculate where the text center is relative to the scroll container
                    const textCenterInScroll = targetRect.top + targetRect.height / 2 - containerRect.top + container.scrollTop;
                    // Place it at the same anchor point (35% from top)
                    container.scrollTop = textCenterInScroll - containerRect.height * 0.35;
                }
            } else {
                // Fallback to ratio-based scroll
                const maxScroll = container.scrollHeight - container.clientHeight;
                container.scrollTop = (anchor.ratio || 0) * maxScroll;
            }
        });
    });
}


// ═══════════════════════════════════════════
// ─── File Handling ───
// ═══════════════════════════════════════════

function handleFile(file) {
    if (!file || file.type !== 'application/pdf') {
        showError('Please upload a valid PDF file.');
        return;
    }
    if (file.size > 200 * 1024 * 1024) {
        showError('File is too large. Maximum 200MB.');
        return;
    }

    state.fileName = file.name;
    state.fileSize = file.size;

    // Show progress
    dom.dropZone.style.display = 'none';
    dom.recentFiles.style.display = 'none';
    dom.uploadProgress.style.display = 'block';
    dom.progressFilename.textContent = file.name;
    dom.progressFill.style.width = '0%';
    dom.progressPercent.textContent = '0%';
    dom.progressStatus.textContent = 'Reading file…';

    const reader = new FileReader();
    reader.onprogress = (e) => {
        if (e.lengthComputable) {
            const pct = Math.round((e.loaded / e.total) * 50);
            dom.progressFill.style.width = pct + '%';
            dom.progressPercent.textContent = pct + '%';
        }
    };
    reader.onload = async (e) => {
        dom.progressStatus.textContent = 'Processing PDF…';
        dom.progressFill.style.width = '50%';
        dom.progressPercent.textContent = '50%';
        try {
            await loadPDF(new Uint8Array(e.target.result));
        } catch (err) {
            console.error('PDF load error:', err);
            showError('Failed to process PDF: ' + err.message);
            resetUploadUI();
        }
    };
    reader.onerror = () => {
        showError('Failed to read file.');
        resetUploadUI();
    };
    reader.readAsArrayBuffer(file);
}

function resetUploadUI() {
    dom.dropZone.style.display = '';
    dom.uploadProgress.style.display = 'none';
    loadRecentFiles();
}

function showError(msg) {
    alert(msg); // Simple for now
}

// ═══════════════════════════════════════════
// ─── PDF Loading & Rendering ───
// ═══════════════════════════════════════════

async function loadPDF(data) {
    const loadingTask = pdfjsLib.getDocument({ data });
    const pdf = await loadingTask.promise;
    state.pdf = pdf;
    state.totalPages = pdf.numPages;

    dom.progressFill.style.width = '60%';
    dom.progressPercent.textContent = '60%';
    dom.progressStatus.textContent = `Rendering ${state.totalPages} pages…`;

    // Render all pages
    await renderAllPages(pdf);

    // Setup UI
    dom.progressFill.style.width = '100%';
    dom.progressPercent.textContent = '100%';
    dom.progressStatus.textContent = 'Complete!';

    // Save to recent
    saveToRecent();

    // Transition to reader
    setTimeout(() => switchToReader(), 400);
}

async function renderAllPages(pdf) {
    dom.pagesWrapper.innerHTML = '';
    state.pageElements = [];
    state.renderedPages.clear();

    const batchSize = 5;
    for (let i = 0; i < pdf.numPages; i += batchSize) {
        const batch = [];
        for (let j = i; j < Math.min(i + batchSize, pdf.numPages); j++) {
            batch.push(renderPage(pdf, j + 1));
        }
        await Promise.all(batch);

        // Update progress
        const progress = 60 + Math.floor((Math.min(i + batchSize, pdf.numPages) / pdf.numPages) * 35);
        dom.progressFill.style.width = progress + '%';
        dom.progressPercent.textContent = progress + '%';
        dom.progressStatus.textContent = `Rendering page ${Math.min(i + batchSize, pdf.numPages)} of ${pdf.numPages}…`;
        if (dom.loadingDetail) {
            dom.loadingDetail.textContent = `${Math.min(i + batchSize, pdf.numPages)} / ${pdf.numPages}`;
        }
    }
}

async function renderPage(pdf, pageNum) {
    const page = await pdf.getPage(pageNum);

    // Extract text content
    const textContent = await page.getTextContent();
    const textItems = textContent.items;

    // Build HTML from text items — group by vertical position to form paragraphs
    let html = '';
    if (textItems.length > 0) {
        html = buildHTMLFromTextItems(textItems, page);
    }

    // If no text content, render as canvas image
    if (!html.trim()) {
        html = await renderPageAsCanvas(page, pageNum);
    }

    // Create page element
    const pageEl = document.createElement('div');
    pageEl.className = 'page-block';
    pageEl.dataset.page = pageNum;
    pageEl.innerHTML = html + `<span class="page-number">${pageNum}</span>`;

    // Insert in correct order
    const existingPages = dom.pagesWrapper.querySelectorAll('.page-block');
    let inserted = false;
    for (const existing of existingPages) {
        if (parseInt(existing.dataset.page) > pageNum) {
            dom.pagesWrapper.insertBefore(pageEl, existing);
            inserted = true;
            break;
        }
    }
    if (!inserted) {
        dom.pagesWrapper.appendChild(pageEl);
    }

    state.pageElements.push(pageEl);
    state.renderedPages.set(pageNum, html);
}

function buildHTMLFromTextItems(items, page) {
    if (items.length === 0) return '';

    const viewport = page.getViewport({ scale: 1 });
    const pageHeight = viewport.height;

    // Sort by vertical position (top to bottom), then horizontal
    const sortedItems = items
        .filter(item => item.str && item.str.trim().length > 0)
        .map(item => {
            const tx = item.transform;
            return {
                str: item.str,
                x: tx[4],
                y: pageHeight - tx[5], // Convert coordinate system
                fontSize: Math.abs(tx[0]) || Math.abs(tx[3]) || 12,
                fontName: item.fontName || '',
                width: item.width,
                height: item.height,
                hasEOL: item.hasEOL,
            };
        })
        .sort((a, b) => {
            const yDiff = a.y - b.y;
            if (Math.abs(yDiff) > 3) return yDiff;
            return a.x - b.x;
        });

    // Group into lines (items with similar Y)
    const lines = [];
    let currentLine = [sortedItems[0]];

    for (let i = 1; i < sortedItems.length; i++) {
        const item = sortedItems[i];
        const prevItem = currentLine[currentLine.length - 1];
        const yThreshold = Math.max(prevItem.fontSize, item.fontSize) * 0.5;

        if (Math.abs(item.y - prevItem.y) < yThreshold) {
            currentLine.push(item);
        } else {
            // Sort line items by x
            currentLine.sort((a, b) => a.x - b.x);
            lines.push(currentLine);
            currentLine = [item];
        }
    }
    if (currentLine.length > 0) {
        currentLine.sort((a, b) => a.x - b.x);
        lines.push(currentLine);
    }

    // Group lines into paragraphs
    const paragraphs = [];
    let currentParagraph = { lines: [lines[0]], fontSize: lines[0][0].fontSize };

    for (let i = 1; i < lines.length; i++) {
        const line = lines[i];
        const prevLine = lines[i - 1];
        const lineY = line[0].y;
        const prevLineY = prevLine[0].y;
        const gap = lineY - prevLineY;
        const avgFontSize = (line[0].fontSize + prevLine[0].fontSize) / 2;
        const lineSpacing = avgFontSize * 1.6;
        const isNewParagraph = gap > lineSpacing * 1.3;
        const fontSizeChanged = Math.abs(line[0].fontSize - prevLine[0].fontSize) > 2;

        if (isNewParagraph || fontSizeChanged) {
            paragraphs.push(currentParagraph);
            currentParagraph = { lines: [line], fontSize: line[0].fontSize };
        } else {
            currentParagraph.lines.push(line);
        }
    }
    paragraphs.push(currentParagraph);

    // Convert paragraphs to HTML
    let html = '';
    const medianFontSize = getMedianFontSize(sortedItems);

    for (const para of paragraphs) {
        const text = para.lines
            .map(line => line.map(item => item.str).join(' '))
            .join(' ')
            .replace(/\s+/g, ' ')
            .trim();

        if (!text) continue;

        const fs = para.fontSize;
        if (fs > medianFontSize * 1.8) {
            html += `<h1>${escapeHtml(text)}</h1>\n`;
        } else if (fs > medianFontSize * 1.4) {
            html += `<h2>${escapeHtml(text)}</h2>\n`;
        } else if (fs > medianFontSize * 1.15) {
            html += `<h3>${escapeHtml(text)}</h3>\n`;
        } else {
            html += `<p>${escapeHtml(text)}</p>\n`;
        }
    }

    return html;
}

function getMedianFontSize(items) {
    const sizes = items.map(i => i.fontSize).sort((a, b) => a - b);
    const mid = Math.floor(sizes.length / 2);
    return sizes.length % 2 !== 0 ? sizes[mid] : (sizes[mid - 1] + sizes[mid]) / 2;
}

function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str;
    return div.innerHTML;
}

async function renderPageAsCanvas(page, pageNum) {
    const scale = 2; // Higher resolution
    const viewport = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext('2d');

    await page.render({ canvasContext: ctx, viewport }).promise;

    // Convert to img for better performance
    const dataUrl = canvas.toDataURL('image/png');
    return `<img src="${dataUrl}" alt="Page ${pageNum}" style="width:100%;height:auto;" />`;
}


// ═══════════════════════════════════════════
// ─── Screen Management ───
// ═══════════════════════════════════════════

function switchToReader() {
    dom.uploadScreen.classList.remove('active');
    dom.uploadScreen.style.pointerEvents = 'none';
    dom.readerScreen.classList.add('active');
    dom.readerScreen.style.pointerEvents = '';

    // Set title
    dom.readerTitle.textContent = state.fileName.replace(/\.pdf$/i, '');

    // Setup page slider
    dom.pageSlider.max = state.totalPages;
    dom.pageSlider.value = 1;

    // Restore saved settings
    restoreSettings();

    // Restore reading position
    const saved = loadSavedState();
    if (saved && saved.fileName === state.fileName) {
        setTimeout(() => {
            if (saved.scrollRatio !== undefined) {
                const container = dom.readerContent;
                const maxScroll = container.scrollHeight - container.clientHeight;
                container.scrollTop = saved.scrollRatio * maxScroll;
            }
        }, 300);
    }

    // Show nav buttons
    updateNavButtons();

    // Update indicators
    updatePageIndicator();
}

function switchToUpload() {
    saveReadingState();
    dom.readerScreen.classList.remove('active');
    dom.readerScreen.style.pointerEvents = 'none';
    dom.uploadScreen.classList.add('active');
    dom.uploadScreen.style.pointerEvents = '';
    resetUploadUI();

    // Reset state
    state.pdf = null;
    state.totalPages = 0;
    state.renderedPages.clear();
    state.pageElements = [];
    dom.pagesWrapper.innerHTML = '';
}


// ═══════════════════════════════════════════
// ─── Theme Management ───
// ═══════════════════════════════════════════

function setTheme(theme) {
    state.theme = theme;
    document.body.setAttribute('data-theme', theme);

    // Update theme picker active state
    $$('.theme-option').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.theme === theme);
    });

    saveSettings();
}

function cycleTheme() {
    const themes = ['light', 'sepia', 'dark', 'midnight'];
    const idx = themes.indexOf(state.theme);
    const next = themes[(idx + 1) % themes.length];
    setTheme(next);
}


// ═══════════════════════════════════════════
// ─── Font & Zoom Controls ───
// ═══════════════════════════════════════════

// ─── Font Size Toast ───
let toastTimer;
function showFontSizeToast(size) {
    const MIN = 12, MAX = 32;
    const pct = ((size - MIN) / (MAX - MIN)) * 100;
    dom.toastSizeValue.textContent = size + 'px';
    dom.toastBarFill.style.width = pct + '%';
    dom.fontSizeToast.classList.add('visible');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        dom.fontSizeToast.classList.remove('visible');
    }, 1200);
}

function setFontSize(size) {
    const anchor = captureAnchor();
    size = Math.max(12, Math.min(32, size));
    state.fontSize = size;
    document.documentElement.style.setProperty('--font-size', size + 'px');
    // Sync settings panel slider
    dom.fontSizeSlider.value = size;
    dom.fontSizeValue.textContent = size + 'px';
    // Sync quick header display
    dom.quickFontSizeDisplay.textContent = size + 'px';
    // Show toast feedback
    showFontSizeToast(size);
    saveSettings();
    restoreAnchor(anchor);
}

function setLineHeight(lh) {
    const anchor = captureAnchor();
    lh = Math.max(1.2, Math.min(2.4, parseFloat(lh.toFixed(1))));
    state.lineHeight = lh;
    document.documentElement.style.setProperty('--line-height', lh);
    dom.lineSpacingSlider.value = lh;
    dom.lineSpacingValue.textContent = lh.toFixed(1);
    saveSettings();
    requestAnimationFrame(() => restoreAnchor(anchor));
}

function setZoom(zoom) {
    const anchor = captureAnchor();
    zoom = Math.max(50, Math.min(200, zoom));
    state.zoom = zoom;
    document.documentElement.style.setProperty('--zoom', zoom / 100);
    dom.zoomSlider.value = zoom;
    dom.zoomValue.textContent = zoom + '%';
    saveSettings();
    requestAnimationFrame(() => restoreAnchor(anchor));
}

function setFont(fontFamily) {
    const anchor = captureAnchor();
    state.fontFamily = fontFamily;
    document.documentElement.style.setProperty('--font-reading', fontFamily);
    $$('.font-option').forEach(btn => {
        btn.classList.toggle('active', btn.dataset.font === fontFamily);
    });
    saveSettings();
    requestAnimationFrame(() => restoreAnchor(anchor));
}


// ═══════════════════════════════════════════
// ─── Page Navigation ───
// ═══════════════════════════════════════════

function getCurrentVisiblePage() {
    const container = dom.readerContent;
    const containerRect = container.getBoundingClientRect();
    const centerY = containerRect.top + containerRect.height / 3;

    let closestPage = 1;
    let closestDist = Infinity;

    const pageBlocks = dom.pagesWrapper.querySelectorAll('.page-block');
    pageBlocks.forEach(block => {
        const rect = block.getBoundingClientRect();
        const dist = Math.abs(rect.top + rect.height / 2 - centerY);
        if (dist < closestDist) {
            closestDist = dist;
            closestPage = parseInt(block.dataset.page);
        }
    });

    return closestPage;
}

function scrollToPage(pageNum) {
    pageNum = Math.max(1, Math.min(state.totalPages, pageNum));
    const target = dom.pagesWrapper.querySelector(`.page-block[data-page="${pageNum}"]`);
    if (target) {
        target.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    state.currentPage = pageNum;
    updatePageIndicator();
}

function nextPage() {
    const current = getCurrentVisiblePage();
    if (current < state.totalPages) {
        scrollToPage(current + 1);
    }
}

function prevPage() {
    const current = getCurrentVisiblePage();
    if (current > 1) {
        scrollToPage(current - 1);
    }
}

function updatePageIndicator() {
    const page = getCurrentVisiblePage();
    state.currentPage = page;
    dom.pageIndicator.textContent = `Page ${page} of ${state.totalPages}`;
    dom.pageSlider.value = page;

    const container = dom.readerContent;
    const scrollRatio = container.scrollTop / Math.max(1, container.scrollHeight - container.clientHeight);
    const percent = Math.round(scrollRatio * 100);
    dom.percentIndicator.textContent = percent + '%';

    updateNavButtons();
}

function updateNavButtons() {
    const page = getCurrentVisiblePage();
    dom.btnPrev.classList.toggle('visible', page > 1);
    dom.btnNext.classList.toggle('visible', page < state.totalPages);
}


// ═══════════════════════════════════════════
// ─── Settings Panel ───
// ═══════════════════════════════════════════

function openSettings() {
    dom.settingsPanel.classList.add('open');
}

function closeSettings() {
    dom.settingsPanel.classList.remove('open');
}


// ═══════════════════════════════════════════
// ─── LocalStorage ───
// ═══════════════════════════════════════════

function saveSettings() {
    const settings = {
        fontSize: state.fontSize,
        lineHeight: state.lineHeight,
        zoom: state.zoom,
        fontFamily: state.fontFamily,
        theme: state.theme,
    };
    try {
        localStorage.setItem(STORAGE_KEY + '-settings', JSON.stringify(settings));
    } catch (e) { /* ignore */ }
}

function restoreSettings() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY + '-settings');
        if (raw) {
            const s = JSON.parse(raw);
            if (s.fontSize) setFontSize(s.fontSize);
            if (s.lineHeight) setLineHeight(s.lineHeight);
            if (s.zoom) setZoom(s.zoom);
            if (s.fontFamily) setFont(s.fontFamily);
            if (s.theme) setTheme(s.theme);
        }
    } catch (e) { /* ignore */ }
}

function saveReadingState() {
    if (!state.fileName) return;
    const container = dom.readerContent;
    const scrollRatio = container.scrollTop / Math.max(1, container.scrollHeight - container.clientHeight);
    const data = {
        fileName: state.fileName,
        currentPage: state.currentPage,
        scrollRatio,
        timestamp: Date.now(),
    };
    try {
        localStorage.setItem(STORAGE_KEY + '-position-' + state.fileName, JSON.stringify(data));
    } catch (e) { /* ignore */ }
}

function loadSavedState() {
    if (!state.fileName) return null;
    try {
        const raw = localStorage.getItem(STORAGE_KEY + '-position-' + state.fileName);
        return raw ? JSON.parse(raw) : null;
    } catch (e) { return null; }
}

function saveToRecent() {
    try {
        let recent = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
        // Remove existing entry for this file
        recent = recent.filter(r => r.name !== state.fileName);
        recent.unshift({
            name: state.fileName,
            size: state.fileSize,
            pages: state.totalPages,
            timestamp: Date.now(),
        });
        // Keep last 10
        recent = recent.slice(0, 10);
        localStorage.setItem(RECENT_KEY, JSON.stringify(recent));
    } catch (e) { /* ignore */ }
}

function loadRecentFiles() {
    try {
        const recent = JSON.parse(localStorage.getItem(RECENT_KEY) || '[]');
        if (recent.length === 0) {
            dom.recentFiles.style.display = 'none';
            return;
        }

        dom.recentFiles.style.display = 'block';
        dom.recentList.innerHTML = '';

        for (const item of recent) {
            const div = document.createElement('div');
            div.className = 'recent-item';
            const savedPos = localStorage.getItem(STORAGE_KEY + '-position-' + item.name);
            let progressPct = 0;
            if (savedPos) {
                const pos = JSON.parse(savedPos);
                progressPct = Math.round((pos.scrollRatio || 0) * 100);
            }

            div.innerHTML = `
        <div class="recent-item-icon">PDF</div>
        <div class="recent-item-info">
          <div class="recent-item-name">${escapeHtml(item.name)}</div>
          <div class="recent-item-meta">${item.pages} pages · ${formatFileSize(item.size)}</div>
        </div>
        <div class="recent-item-progress">
          <div class="recent-item-progress-fill" style="width:${progressPct}%"></div>
        </div>
      `;

            // Make recent items clickable — open file picker to re-upload
            div.addEventListener('click', () => {
                dom.fileInput.click();
            });

            dom.recentList.appendChild(div);
        }
    } catch (e) {
        dom.recentFiles.style.display = 'none';
    }
}

function formatFileSize(bytes) {
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

// Auto-save reading position periodically
let saveTimer;
function debounceSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => saveReadingState(), 1000);
}


// ═══════════════════════════════════════════
// ─── Event Listeners ───
// ═══════════════════════════════════════════

function initEventListeners() {
    // ─── Upload Events ───
    dom.dropZone.addEventListener('click', () => dom.fileInput.click());
    dom.dropZone.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            dom.fileInput.click();
        }
    });

    dom.fileInput.addEventListener('change', (e) => {
        if (e.target.files.length > 0) handleFile(e.target.files[0]);
    });

    // Drag & Drop
    dom.dropZone.addEventListener('dragover', (e) => {
        e.preventDefault();
        dom.dropZone.classList.add('drag-over');
    });
    dom.dropZone.addEventListener('dragleave', () => {
        dom.dropZone.classList.remove('drag-over');
    });
    dom.dropZone.addEventListener('drop', (e) => {
        e.preventDefault();
        dom.dropZone.classList.remove('drag-over');
        if (e.dataTransfer.files.length > 0) handleFile(e.dataTransfer.files[0]);
    });

    // ─── Reader Controls ───
    dom.btnBack.addEventListener('click', switchToUpload);
    dom.btnSettings.addEventListener('click', openSettings);
    dom.btnCloseSettings.addEventListener('click', closeSettings);
    dom.settingsOverlay.addEventListener('click', closeSettings);
    dom.btnTheme.addEventListener('click', cycleTheme);

    // Navigation
    dom.btnPrev.addEventListener('click', prevPage);
    dom.btnNext.addEventListener('click', nextPage);

    // Keyboard navigation
    document.addEventListener('keydown', (e) => {
        if (!dom.readerScreen.classList.contains('active')) return;
        if (dom.settingsPanel.classList.contains('open')) {
            if (e.key === 'Escape') closeSettings();
            return;
        }

        switch (e.key) {
            case 'ArrowRight':
            case 'PageDown':
                e.preventDefault();
                nextPage();
                break;
            case 'ArrowLeft':
            case 'PageUp':
                e.preventDefault();
                prevPage();
                break;
            case 'Home':
                e.preventDefault();
                scrollToPage(1);
                break;
            case 'End':
                e.preventDefault();
                scrollToPage(state.totalPages);
                break;
            case 'Escape':
                // Toggle header/footer visibility
                dom.readerHeader.classList.toggle('hidden');
                dom.readerFooter.classList.toggle('hidden');
                break;
            case '+':
            case '=':
                if (!e.ctrlKey && !e.metaKey) {
                    e.preventDefault();
                    setFontSize(state.fontSize + 1);
                }
                break;
            case '-':
            case '_':
                if (!e.ctrlKey && !e.metaKey) {
                    e.preventDefault();
                    setFontSize(state.fontSize - 1);
                }
                break;
        }
    });

    // Font size controls (settings panel)
    dom.fontSizeSlider.addEventListener('input', (e) => setFontSize(parseInt(e.target.value)));
    dom.btnFontDecrease.addEventListener('click', () => setFontSize(state.fontSize - 1));
    dom.btnFontIncrease.addEventListener('click', () => setFontSize(state.fontSize + 1));

    // Quick font size controls (header bar)
    dom.btnQuickFontDecrease.addEventListener('click', () => setFontSize(state.fontSize - 1));
    dom.btnQuickFontIncrease.addEventListener('click', () => setFontSize(state.fontSize + 1));

    // Line spacing controls
    dom.lineSpacingSlider.addEventListener('input', (e) => setLineHeight(parseFloat(e.target.value)));
    dom.btnSpacingDecrease.addEventListener('click', () => setLineHeight(state.lineHeight - 0.1));
    dom.btnSpacingIncrease.addEventListener('click', () => setLineHeight(state.lineHeight + 0.1));

    // Zoom controls
    dom.zoomSlider.addEventListener('input', (e) => setZoom(parseInt(e.target.value)));
    dom.btnZoomOut.addEventListener('click', () => setZoom(state.zoom - 10));
    dom.btnZoomIn.addEventListener('click', () => setZoom(state.zoom + 10));

    // Font family
    $$('.font-option').forEach(btn => {
        btn.addEventListener('click', () => setFont(btn.dataset.font));
    });

    // Theme selector
    $$('.theme-option').forEach(btn => {
        btn.addEventListener('click', () => setTheme(btn.dataset.theme));
    });

    // Page slider
    dom.pageSlider.addEventListener('input', (e) => {
        scrollToPage(parseInt(e.target.value));
    });

    // Scroll tracking
    dom.readerContent.addEventListener('scroll', () => {
        updatePageIndicator();
        debounceSave();
    }, { passive: true });

    // Touch swipe for mobile
    let touchStartX = 0, touchStartY = 0;
    dom.readerContent.addEventListener('touchstart', (e) => {
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
    }, { passive: true });

    dom.readerContent.addEventListener('touchend', (e) => {
        const dx = e.changedTouches[0].clientX - touchStartX;
        const dy = e.changedTouches[0].clientY - touchStartY;
        if (Math.abs(dx) > 80 && Math.abs(dx) > Math.abs(dy) * 2) {
            if (dx > 0) prevPage();
            else nextPage();
        }
    }, { passive: true });

    // Save before leaving
    window.addEventListener('beforeunload', () => saveReadingState());

    // Ctrl+Scroll zoom
    dom.readerContent.addEventListener('wheel', (e) => {
        if (e.ctrlKey) {
            e.preventDefault();
            const delta = e.deltaY > 0 ? -5 : 5;
            setZoom(state.zoom + delta);
        }
    }, { passive: false });
}


// ═══════════════════════════════════════════
// ─── Initialization ───
// ═══════════════════════════════════════════

function init() {
    // Restore theme immediately
    try {
        const raw = localStorage.getItem(STORAGE_KEY + '-settings');
        if (raw) {
            const s = JSON.parse(raw);
            if (s.theme) {
                document.body.setAttribute('data-theme', s.theme);
                state.theme = s.theme;
            }
        }
    } catch (e) { /* ignore */ }

    // Load recent files
    loadRecentFiles();

    // Init event listeners
    initEventListeners();
}

init();
