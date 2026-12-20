/**
 * Backend Server for Philippine Location Parser v5
 * LLM-First System: Direct extraction with the configured OpenAI model (default GPT-6 Luna)
 */

require('dotenv').config();

const express = require('express');
const cors = require('cors');
const path = require('path');
const multer = require('multer');
// Use simplified exports for structure only
const {
  createEmptyLocation,
  normalizeLocationFields,
  hasLocationData
} = require('./parsers/location-parser-v5');

console.log('Using Location Parser v5 with LLM-First extraction');
const LLMExtractor = require('./utils/llm-extractor');
const SentimentClassifier = require('./utils/sentiment-classifier');
const CategoryClassifier = require('./utils/category-classifier');
const { OPENAI_MODEL } = require('./utils/openai-model');
const { formatNormalizedLocation } = require('./parsers/location-normalizer');
const { extractFromCSV } = require('./utils/sheet-parser');
const { preprocessText, getContextAnalysis } = require('./utils/context-detector');
const { processBatch, estimateProcessingTime } = require('./utils/batch-processor');
const { getCacheInstance } = require('./utils/cache-manager');

const app = express();
const PORT = process.env.PORT || 3002;

// Initialize default LLM extractor (fallback for requests without user key)
const defaultLLMExtractor = new LLMExtractor(process.env.OPENAI_API_KEY);

/**
 * Validate OpenAI API key format
 */
function validateApiKey(apiKey) {
  if (!apiKey || typeof apiKey !== 'string') {
    return false;
  }

  // OpenAI keys start with 'sk-' and are at least 20 characters
  return apiKey.startsWith('sk-') && apiKey.length >= 20;
}

/**
 * Get LLM extractor instance (user-provided key REQUIRED)
 */
function getLLMExtractor(userApiKey) {
  // If user provides a valid key, create instance with it
  if (userApiKey && validateApiKey(userApiKey)) {
    console.log('🔑 Using user-provided API key');
    return new LLMExtractor(userApiKey);
  }

  // NO FALLBACK - Return disabled extractor
  console.log('⚠️ No valid API key provided - LLM features disabled');
  return new LLMExtractor(null); // Creates disabled extractor
}

/**
 * Merge hint strings while avoiding duplicates.
 */
function mergeHintStrings(existingHint, additionalHints = []) {
  const parts = new Set();

  if (existingHint) {
    existingHint.split(/;\s*/).forEach(part => {
      const trimmed = part.trim();
      if (trimmed) {
        parts.add(trimmed);
      }
    });
  }

  additionalHints.forEach(hintValue => {
    if (!hintValue) return;
    hintValue.split(/;\s*/).forEach(part => {
      const trimmed = part.trim();
      if (trimmed) {
        parts.add(trimmed);
      }
    });
  });

  if (parts.size === 0) {
    return '';
  }

  return Array.from(parts.values()).join('; ');
}

/**
 * Extract sanitized category label and hint text.
 */
function extractCategoryDetails(rawCategory) {
  if (rawCategory == null) {
    return { label: '', hint: '' };
  }

  const categoryString = typeof rawCategory === 'string'
    ? rawCategory
    : String(rawCategory);

  const contextParts = [];
  let sanitized = categoryString.replace(/\(([^)]+)\)/g, (_, group) => {
    const hintText = group.replace(/\s+/g, ' ').trim();
    if (hintText) {
      contextParts.push(hintText);
    }
    return '';
  });

  sanitized = sanitized
    .replace(/^[\s]*[-–—•]+\s*/, '')
    .replace(/^[\s]*\d+\)\s*/, '')
    .replace(/^[\s]*\d+\.\s*/, '')
    .replace(/^[\s]*[IVXLC]+\.\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/:\s*$/, '');

  return {
    label: sanitized,
    hint: contextParts.join('; ')
  };
}

/**
 * Sanitize category configuration (labels + hints).
 */
function sanitizeCategoryConfig(rawCategories, providedHints = {}) {
  const result = {
    categories: [],
    hints: {}
  };

  const candidateCategories = Array.isArray(rawCategories) ? rawCategories : [];
  const hintMap = providedHints && typeof providedHints === 'object' ? providedHints : {};

  candidateCategories.forEach(rawCategory => {
    const { label, hint } = extractCategoryDetails(rawCategory);
    if (!label) {
      return;
    }

    if (!result.categories.includes(label)) {
      result.categories.push(label);
    }

    const directHint = hintMap[rawCategory] || hintMap[label];
    const merged = mergeHintStrings(result.hints[label], [hint, directHint]);
    if (merged) {
      result.hints[label] = merged;
    }
  });

  Object.entries(hintMap).forEach(([rawKey, value]) => {
    const { label: sanitizedLabel, hint: derivedHint } = extractCategoryDetails(rawKey);

    if (!sanitizedLabel) {
      return;
    }

    if (!result.categories.includes(sanitizedLabel)) {
      result.categories.push(sanitizedLabel);
    }

    const merged = mergeHintStrings(result.hints[sanitizedLabel], [derivedHint, value]);
    if (merged) {
      result.hints[sanitizedLabel] = merged;
    }
  });

  return result;
}

// Configure multer for file uploads
const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 10 * 1024 * 1024 // 10MB limit
  }
});

// Initialize cache
const cache = getCacheInstance({
  maxSize: 5000,      // Store up to 5000 results
  ttl: 86400000       // 24 hours TTL
});

// Middleware
app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static(path.join(__dirname)));

/**
 * Format location for output
 */
function formatLocationString(location) {
  // Use the normalizer to format with proper casing and standardization
  return formatNormalizedLocation(location);
}

/**
 * Process text with LLM-first extraction
 */
async function processLLMFirst(text, useLLM = true, llmExtractor = defaultLLMExtractor) {
  // Check cache first
  const cacheKey = cache.generateKey(text, { useLLM });
  const cachedResult = cache.get(cacheKey);
  if (cachedResult) {
    console.log('💾 Cache hit!');
    return { ...cachedResult, cached: true };
  }

  // Early exit for obvious non-locations
  if (!text || text.trim().length < 5) {
    const result = {
      text,
      location: createEmptyLocation(),
      formatted: formatLocationString(null),
      confidence: 95,
      method: 'early_exit',
      reasoning: 'Text too short to contain location'
    };
    cache.set(cacheKey, result);
    return result;
  }

  // Skip processing for @mention-only texts
  const trimmedText = text.trim();
  if (/^@\w+(\s+@\w+)*$/.test(trimmedText)) {
    const result = {
      text,
      location: createEmptyLocation(),
      formatted: formatLocationString(null),
      confidence: 95,
      method: 'early_exit',
      reasoning: 'Only contains @mentions'
    };
    cache.set(cacheKey, result);
    return result;
  }

  // If LLM is disabled, return empty location
  if (!useLLM || !llmExtractor.enabled) {
    return {
      text,
      location: createEmptyLocation(),
      formatted: formatLocationString(null),
      confidence: 0,
      method: 'llm_disabled',
      reasoning: 'LLM extraction is disabled'
    };
  }

  // LLM-First Extraction - Send directly to the configured OpenAI model
  console.log(`🤖 LLM-First Extraction with ${OPENAI_MODEL}...`);
  try {
    const llmResult = await llmExtractor.extractLocation(text);

    // Process the LLM result
    if (llmResult.hasLocation && llmResult.location) {
      // Normalize the location fields
      const normalizedLocation = normalizeLocationFields(llmResult.location);

      const result = {
        text,
        location: normalizedLocation,
        formatted: formatLocationString(normalizedLocation),
        confidence: llmResult.confidence,
        method: llmResult.method || 'llm_extracted',
        reasoning: llmResult.reasoning,
        pass: 'LLM-First'
      };

      // Cache the result
      cache.set(cacheKey, result);
      return result;
    }

    // No location found by LLM
    const result = {
      text,
      location: createEmptyLocation(),
      formatted: formatLocationString(null),
      confidence: llmResult.confidence || 90,
      method: llmResult.method || 'llm_no_location',
      reasoning: llmResult.reasoning || 'No location identified',
      pass: 'LLM-First'
    };

    // Cache the result
    cache.set(cacheKey, result);
    return result;

  } catch (error) {
    console.error('LLM extraction error:', error);

    // Return empty location on error
    const result = {
      text,
      location: createEmptyLocation(),
      formatted: formatLocationString(null),
      confidence: 0,
      method: 'error',
      error: error.message,
      reasoning: 'LLM extraction failed',
      pass: 'Error'
    };

    cache.set(cacheKey, result);
    return result;
  }
}

/**
 * API endpoint to process batch of texts (multi-mode support)
 */
app.post('/api/batch-parse', async (req, res) => {
  try {
    const {
      texts,
      mode = 'location',  // 'location' | 'sentiment' | 'category'
      useLLM = true,
      parallel = true,
      batchSize = 15,
      sessionId,
      apiKey,
      // Mode-specific parameters
      entity,
      sentimentLabels,
      categories,
      categoryHints = {},
      description
    } = req.body;

    let sanitizedCategoryConfig = null;

    if (!texts || !Array.isArray(texts)) {
      return res.status(400).json({ error: 'Texts array is required' });
    }

    // Validate mode-specific requirements
    if (mode === 'sentiment') {
      if (!entity) {
        return res.status(400).json({ error: 'Entity is required for sentiment classification mode' });
      }
      if (!sentimentLabels || !Array.isArray(sentimentLabels) || sentimentLabels.length === 0) {
        return res.status(400).json({ error: 'Sentiment labels array is required for sentiment mode' });
      }
    }

    if (mode === 'category') {
      sanitizedCategoryConfig = sanitizeCategoryConfig(categories, categoryHints);
      if (sanitizedCategoryConfig.categories.length === 0) {
        return res.status(400).json({ error: 'Categories array is required for category mode' });
      }
    }

    // Get appropriate classifier based on mode
    let classifier;
    if (mode === 'location') {
      classifier = getLLMExtractor(apiKey);
    } else if (mode === 'sentiment') {
      classifier = new SentimentClassifier(apiKey);
    } else if (mode === 'category') {
      classifier = new CategoryClassifier(apiKey);
    } else {
      return res.status(400).json({ error: 'Invalid mode. Must be "location", "sentiment", or "category"' });
    }

    console.log(`\n📊 Processing ${texts.length} texts in ${mode} mode...`);
    console.log('═'.repeat(50));

    // Estimate processing time
    const estimate = estimateProcessingTime(texts, useLLM);
    console.log(`⏱️ Estimated time: ${estimate.estimatedSeconds}s (${estimate.llmCalls} LLM calls)`);

    // Start chunked response to prevent proxy timeout on large batches
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('X-Accel-Buffering', 'no');
    const keepAliveInterval = setInterval(() => {
      try { res.write(' '); } catch (e) { /* connection closed */ }
    }, 10000);

    // Send initial progress update if sessionId provided
    if (sessionId) {
      sendProgressUpdate(sessionId, {
        type: 'started',
        total: texts.length,
        estimatedTime: estimate.estimatedSeconds,
        mode
      });
    }

    let results;
    let startTime = Date.now();

    // For sentiment and category modes, use the new batch classifyAll method
    // which sends multiple texts per API call (like chewy-byd pattern)
    if (mode === 'sentiment' || mode === 'category') {
      const progressCallback = (done, total) => {
        if (sessionId) {
          const elapsed = Date.now() - startTime;
          const avgTimePerItem = done > 0 ? elapsed / done : 1000;
          const remaining = total - done;
          const estimatedRemaining = Math.round((remaining * avgTimePerItem) / 1000);

          sendProgressUpdate(sessionId, {
            type: 'progress',
            current: done,
            total,
            percentage: Math.round((done / total) * 100),
            estimatedRemaining
          });
        }
        if (done % 50 === 0 || done === total) {
          console.log(`  Progress: ${Math.round((done / total) * 100)}% (${done}/${total})`);
        }
      };

      if (mode === 'sentiment') {
        console.log(`🚀 Using batched parallel classification (30 texts/call, 5 workers)`);
        results = await classifier.classifyAll(texts, entity, sentimentLabels, description, progressCallback);
      } else {
        const activeCategoryConfig = sanitizedCategoryConfig || sanitizeCategoryConfig(categories, categoryHints);
        console.log(`🚀 Using batched parallel classification (30 texts/call, 5 workers)`);
        console.log('  Categories:', activeCategoryConfig.categories.join(', '));
        results = await classifier.classifyAll(texts, activeCategoryConfig.categories, description, activeCategoryConfig.hints, progressCallback);
      }
    } else {
      // Location mode: use existing per-item parallel processing
      let processFunction = (text) => processLLMFirst(text, useLLM, classifier);

    if (parallel && texts.length > 1) {
      // Use parallel batch processing
      console.log(`🚀 Using parallel processing (batch size: ${batchSize})`);

      results = await processBatch(texts, processFunction, {
        batchSize,
        useLLM,
        onProgress: (progress) => {
          // Send real-time progress updates via SSE if sessionId provided
          if (sessionId) {
            const elapsed = Date.now() - startTime;
            const avgTimePerItem = elapsed / progress.current;
            const remainingItems = progress.total - progress.current;
            const estimatedRemaining = Math.round((remainingItems * avgTimePerItem) / 1000);

            sendProgressUpdate(sessionId, {
              type: 'progress',
              current: progress.current,
              total: progress.total,
              percentage: progress.percentage,
              estimatedRemaining,
              currentText: progress.result?.text?.substring(0, 50) + '...',
              hasLocation: progress.result?.location && hasLocationData(progress.result.location)
            });
          }

          if (progress.current % 10 === 0) {
            console.log(`  Progress: ${progress.percentage}% (${progress.current}/${progress.total})`);
          }
        }
      });
    } else {
      // Fallback to sequential processing for single items or if parallel disabled
      console.log(`📝 Using sequential processing`);
      results = [];

      for (let i = 0; i < texts.length; i++) {
        const text = texts[i];
        console.log(`\n[${i + 1}/${texts.length}] Processing: "${text.substring(0, 50)}${text.length > 50 ? '...' : ''}"`);

        // Send progress update if sessionId provided
        if (sessionId) {
          const elapsed = Date.now() - startTime;
          const avgTimePerItem = i > 0 ? elapsed / i : 1000;
          const remainingItems = texts.length - i;
          const estimatedRemaining = Math.round((remainingItems * avgTimePerItem) / 1000);

          sendProgressUpdate(sessionId, {
            type: 'progress',
            current: i,
            total: texts.length,
            percentage: Math.round((i / texts.length) * 100),
            estimatedRemaining,
            currentText: text.substring(0, 50) + '...',
            hasLocation: false
          });
        }

        const result = await processFunction(text);
        results.push(result);
      }
    }
    } // end location mode else block

    // Count successes (mode-specific)
    let successCount = 0;
    results.forEach(result => {
      if (mode === 'location') {
        if (hasLocationData(result.location)) {
          successCount++;
        }
      } else {
        // For sentiment/category: success if classification is not error
        if (result.classification && !result.classification.startsWith('Error:')) {
          successCount++;
        }
      }
    });

    const processingTime = Date.now() - startTime;
    const avgTime = Math.round(processingTime / texts.length);

    console.log('\n═'.repeat(50));
    const successMessage = mode === 'location'
      ? `✨ Processing complete: ${successCount}/${texts.length} with locations`
      : `✨ Classification complete: ${successCount}/${texts.length} successfully classified`;
    console.log(successMessage);
    console.log(`⏱️ Total time: ${processingTime}ms (avg: ${avgTime}ms/item)`);
    if (parallel) {
      const sequentialEstimate = texts.length * avgTime;
      const speedup = (sequentialEstimate / processingTime).toFixed(1);
      console.log(`🚀 Speedup: ${speedup}x faster than sequential`);
    }

    // Send completion notification if sessionId provided
    if (sessionId) {
      sendProgressUpdate(sessionId, {
        type: 'completed',
        total: texts.length,
        successful: successCount,
        successRate: ((successCount / results.length) * 100).toFixed(1),
        totalTime: processingTime
      });
    }

    // Stop keep-alive and send final JSON
    clearInterval(keepAliveInterval);

    res.end(JSON.stringify({
      success: true,
      mode,
      processed: results.length,
      successful: successCount,
      successRate: ((successCount / results.length) * 100).toFixed(1),
      llmEnabled: classifier.enabled,
      processingTime,
      averageTime: avgTime,
      parallel,
      results
    }));

  } catch (error) {
    console.error('Error batch parsing:', error);
    if (res.headersSent) {
      try { clearInterval(keepAliveInterval); } catch (e) {}
      res.end(JSON.stringify({ error: 'Failed to batch parse', details: error.message }));
    } else {
      res.status(500).json({
        error: 'Failed to batch parse',
        details: error.message
      });
    }
  }
});

/**
 * API endpoint to test single text
 */
app.post('/api/parse-text', async (req, res) => {
  try {
    const { text, useLLM = true, apiKey } = req.body;

    if (!text) {
      return res.status(400).json({ error: 'Text is required' });
    }

    // Get LLM extractor (user key or default)
    const llmExtractor = getLLMExtractor(apiKey);

    const result = await processLLMFirst(text, useLLM, llmExtractor);

    res.json({
      success: true,
      ...result
    });

  } catch (error) {
    console.error('Error parsing text:', error);
    res.status(500).json({
      error: 'Failed to parse text',
      details: error.message
    });
  }
});

/**
 * API endpoint for sentiment classification
 */
app.post('/api/classify-sentiment', async (req, res) => {
  try {
    const { text, entity, sentimentLabels, description = '', apiKey } = req.body;

    // Validate required fields
    if (!text) {
      return res.status(400).json({ error: 'Text is required' });
    }

    if (!entity) {
      return res.status(400).json({ error: 'Entity is required for sentiment classification' });
    }

    if (!sentimentLabels || !Array.isArray(sentimentLabels) || sentimentLabels.length === 0) {
      return res.status(400).json({ error: 'Sentiment labels array is required and must not be empty' });
    }

    // Validate API key format
    if (!apiKey || !validateApiKey(apiKey)) {
      return res.status(400).json({
        error: 'Valid OpenAI API key is required',
        details: 'API key must start with "sk-" and be at least 20 characters long'
      });
    }

    console.log(`\n🎭 Sentiment Classification Request:`);
    console.log(`  Text: "${text.substring(0, 50)}${text.length > 50 ? '...' : ''}"`);
    console.log(`  Entity: "${entity}"`);
    console.log(`  Labels: ${sentimentLabels.join(', ')}`);

    // Create sentiment classifier instance with user's API key
    const sentimentClassifier = new SentimentClassifier(apiKey);

    // Classify sentiment
    const result = await sentimentClassifier.classifySentiment(
      text,
      entity,
      sentimentLabels,
      description
    );

    console.log(`  Result: ${result.classification} (confidence: ${result.confidence}%)`);

    res.json({
      success: true,
      text: result.text,
      classification: result.classification,
      confidence: result.confidence,
      method: result.method,
      reasoning: result.reasoning,
      cached: result.cached || false
    });

  } catch (error) {
    console.error('Error classifying sentiment:', error);
    res.status(500).json({
      error: 'Failed to classify sentiment',
      details: error.message
    });
  }
});

/**
 * API endpoint for category classification
 */
app.post('/api/classify-category', async (req, res) => {
  try {
    const { text, categories, categoryHints = {}, description = '', apiKey } = req.body;

    // Validate required fields
    if (!text) {
      return res.status(400).json({ error: 'Text is required' });
    }

    const sanitizedCategoryConfig = sanitizeCategoryConfig(categories, categoryHints);

    if (sanitizedCategoryConfig.categories.length === 0) {
      return res.status(400).json({ error: 'Categories array is required and must not be empty' });
    }

    // Validate API key format
    if (!apiKey || !validateApiKey(apiKey)) {
      return res.status(400).json({
        error: 'Valid OpenAI API key is required',
        details: 'API key must start with "sk-" and be at least 20 characters long'
      });
    }

    console.log(`\n📂 Category Classification Request:`);
    console.log(`  Text: "${text.substring(0, 50)}${text.length > 50 ? '...' : ''}"`);
    console.log(`  Categories: ${sanitizedCategoryConfig.categories.join(', ')}`);

    // Create category classifier instance with user's API key
    const categoryClassifier = new CategoryClassifier(apiKey);

    // Classify category
    const result = await categoryClassifier.classifyCategory(
      text,
      sanitizedCategoryConfig.categories,
      description,
      sanitizedCategoryConfig.hints
    );

    console.log(`  Result: ${result.classification} (confidence: ${result.confidence}%)`);

    res.json({
      success: true,
      text: result.text,
      classification: result.classification,
      confidence: result.confidence,
      method: result.method,
      reasoning: result.reasoning,
      cached: result.cached || false
    });

  } catch (error) {
    console.error('Error classifying category:', error);
    res.status(500).json({
      error: 'Failed to classify category',
      details: error.message
    });
  }
});

/**
 * SSE endpoint for real-time progress updates
 */
app.get('/api/progress-stream/:sessionId', (req, res) => {
  const { sessionId } = req.params;

  // Set up SSE headers
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
    'Access-Control-Allow-Origin': '*'
  });

  // Store the response object for sending updates
  if (!global.progressStreams) {
    global.progressStreams = {};
  }
  global.progressStreams[sessionId] = res;

  // Send initial connection message
  res.write(`data: ${JSON.stringify({ type: 'connected', sessionId })}\n\n`);

  // Clean up on client disconnect
  req.on('close', () => {
    delete global.progressStreams[sessionId];
  });
});

/**
 * Send progress update to SSE stream
 */
function sendProgressUpdate(sessionId, data) {
  const stream = global.progressStreams?.[sessionId];
  if (stream && !stream.finished) {
    try {
      stream.write(`data: ${JSON.stringify(data)}\n\n`);
    } catch (error) {
      // Stream might be closed
      delete global.progressStreams[sessionId];
    }
  }
}

/**
 * API endpoint to detect Google Sheets tabs
 */
app.post('/api/detect-google-sheets', async (req, res) => {
  try {
    const { sheetId } = req.body;

    if (!sheetId) {
      return res.status(400).json({ error: 'Sheet ID is required' });
    }

    const sheetDetector = require('./utils/sheet-detector');
    const sheets = await sheetDetector.detectGoogleSheets(sheetId);

    res.json({ sheets });
  } catch (error) {
    console.error('Error detecting sheets:', error);
    res.status(500).json({ error: 'Failed to detect sheets' });
  }
});

/**
 * API endpoint to detect Excel sheets
 */
app.post('/api/detect-excel-sheets', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const sheetDetector = require('./utils/sheet-detector');
    const sheets = sheetDetector.detectExcelSheets(req.file.buffer);

    res.json({ sheets });
  } catch (error) {
    console.error('Error detecting Excel sheets:', error);
    res.status(500).json({ error: 'Failed to detect sheets' });
  }
});

/**
 * API endpoint to upload and process Excel file
 */
app.post('/api/upload-excel', upload.single('file'), async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const { sheetIndex = 0, columnRange = '' } = req.body;
    const sheetDetector = require('./utils/sheet-detector');
    const sheetParser = require('./utils/sheet-parser');

    // Parse column range
    const range = sheetParser.parseColumnRange(columnRange);

    // Extract data from Excel
    const texts = sheetDetector.extractFromExcel(
      req.file.buffer,
      parseInt(sheetIndex),
      range
    );

    res.json({ texts });
  } catch (error) {
    console.error('Error processing Excel file:', error);
    res.status(500).json({ error: 'Failed to process Excel file' });
  }
});

/**
 * API endpoint to process Google Sheets (multi-mode support)
 * Uses chunked Transfer-Encoding to keep the connection alive during long processing
 */
app.post('/api/process-google-sheet', async (req, res) => {
  try {
    const {
      sheetUrl,
      columnRange,
      mode = 'location',
      useLLM = true,
      sessionId = Date.now().toString(),
      sheetGid,
      apiKey,
      // Mode-specific parameters
      entity,
      sentimentLabels,
      categories,
      categoryHints = {},
      description
    } = req.body;

    let sanitizedCategoryConfig = null;

    if (!sheetUrl) {
      return res.status(400).json({ error: 'Sheet URL is required' });
    }

    // Extract sheet ID
    const match = sheetUrl.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
    if (!match) {
      return res.status(400).json({ error: 'Invalid Google Sheets URL' });
    }

    const sheetId = match[1];

    // Build export URL with optional sheet gid
    let exportUrl = `https://docs.google.com/spreadsheets/d/${sheetId}/export?format=csv`;
    if (sheetGid) {
      exportUrl += `&gid=${sheetGid}`;
    }

    // Fetch the CSV from Google Sheets
    const fetch = require('node-fetch');

    let response;
    try {
      response = await fetch(exportUrl, {
        redirect: 'follow',
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; LocationParser/1.0)'
        },
        timeout: 30000 // 30 second timeout
      });
    } catch (error) {
      console.error('Fetch error:', error);
      return res.status(500).json({
        error: 'Failed to fetch sheet',
        details: error.message
      });
    }

    if (!response.ok) {
      return res.status(400).json({
        error: 'Failed to fetch sheet. Make sure it is publicly viewable.',
        status: response.status
      });
    }

    const csvText = await response.text();

    // Use the sheet parser to extract data based on column range
    const texts = extractFromCSV(csvText, columnRange || 'B:B');

    if (texts.length === 0) {
      return res.status(400).json({
        error: 'No data found in the specified column range',
        details: `Column range: ${columnRange || 'B (default)'}`
      });
    }

    console.log(`\n📊 Extracted ${texts.length} texts from column range: ${columnRange || 'B (default)'}`);

    // Get appropriate classifier based on mode
    let classifier;
    if (mode === 'location') {
      classifier = getLLMExtractor(apiKey);
    } else if (mode === 'sentiment') {
      if (!entity || !sentimentLabels) {
        return res.status(400).json({ error: 'Entity and sentiment labels are required for sentiment mode' });
      }
      classifier = new SentimentClassifier(apiKey);
    } else if (mode === 'category') {
      sanitizedCategoryConfig = sanitizeCategoryConfig(categories, categoryHints);
      if (sanitizedCategoryConfig.categories.length === 0) {
        return res.status(400).json({ error: 'Categories are required for category mode' });
      }
      classifier = new CategoryClassifier(apiKey);
    }

    // Estimate processing time
    const estimate = estimateProcessingTime(texts, useLLM);
    console.log(`⏱️ Estimated time: ${estimate.estimatedSeconds}s`);

    // Send initial progress update
    sendProgressUpdate(sessionId, {
      type: 'started',
      total: texts.length,
      estimatedTime: estimate.estimatedSeconds,
      mode
    });

    // Start chunked response to prevent proxy timeout
    // Send keep-alive whitespace every 10s while processing
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Transfer-Encoding', 'chunked');
    res.setHeader('X-Accel-Buffering', 'no'); // Disable nginx buffering
    const keepAliveInterval = setInterval(() => {
      try { res.write(' '); } catch (e) { /* connection closed */ }
    }, 10000);

    // Process texts through parallel batch system
    console.log(`\n📊 Processing Google Sheet with ${texts.length} rows in ${mode} mode...`);
    console.log('═'.repeat(50));

    const startTime = Date.now();

    // Higher concurrency for faster processing (like BYD dashboard)
    let batchSize = 15;
    if (texts.length > 500) {
      batchSize = 20;
    } else if (texts.length < 50) {
      batchSize = 10;
    }

    // Process based on mode
    let results;

    const progressCallback = (done, total) => {
      const elapsed = Date.now() - startTime;
      const avgTimePerItem = done > 0 ? elapsed / done : 1000;
      const remaining = total - done;
      const estimatedRemaining = Math.round((remaining * avgTimePerItem) / 1000);

      sendProgressUpdate(sessionId, {
        type: 'progress',
        current: done,
        total,
        percentage: Math.round((done / total) * 100),
        estimatedRemaining
      });

      if (done % 50 === 0 || done === total) {
        console.log(`  Progress: ${Math.round((done / total) * 100)}% (${done}/${total})`);
      }
    };

    if (mode === 'sentiment') {
      console.log(`🚀 Using batched parallel classification (30 texts/call, 5 workers)`);
      results = await classifier.classifyAll(texts, entity, sentimentLabels, description, progressCallback);
    } else if (mode === 'category') {
      const activeCategoryConfig = sanitizedCategoryConfig || sanitizeCategoryConfig(categories, categoryHints);
      console.log(`🚀 Using batched parallel classification (30 texts/call, 5 workers)`);
      console.log('  Categories:', activeCategoryConfig.categories.join(', '));
      results = await classifier.classifyAll(texts, activeCategoryConfig.categories, description, activeCategoryConfig.hints, progressCallback);
    } else {
      // Location mode: per-item parallel processing
      let processFunction = (text) => processLLMFirst(text, useLLM, classifier);
      results = await processBatch(texts, processFunction, {
        batchSize,
        useLLM,
        onProgress: (progress) => {
          const elapsed = Date.now() - startTime;
          const avgTimePerItem = elapsed / progress.current;
          const remainingItems = progress.total - progress.current;
          const estimatedRemaining = Math.round((remainingItems * avgTimePerItem) / 1000);

          sendProgressUpdate(sessionId, {
            type: 'progress',
            current: progress.current,
            total: progress.total,
            percentage: progress.percentage,
            estimatedRemaining,
            currentText: progress.result?.text?.substring(0, 50) + '...',
            hasLocation: progress.result?.location && hasLocationData(progress.result.location)
          });

          if (progress.current % 10 === 0 || progress.current === texts.length) {
            console.log(`  Progress: ${progress.percentage}% (${progress.current}/${progress.total})`);
          }
        }
      });
    }

    // Stop keep-alive
    clearInterval(keepAliveInterval);

    // Count successes (mode-specific)
    let successCount = 0;
    results.forEach(result => {
      if (mode === 'location') {
        if (hasLocationData(result.location)) {
          successCount++;
        }
      } else {
        // For sentiment/category: success if classification is not error
        if (result.classification && !result.classification.startsWith('Error:')) {
          successCount++;
        }
      }
    });

    const processingTime = Date.now() - startTime;
    const avgTime = Math.round(processingTime / texts.length);

    console.log('\n═'.repeat(50));
    const successMessage = mode === 'location'
      ? `✨ Sheet processing complete: ${successCount}/${texts.length} with locations`
      : `✨ Sheet classification complete: ${successCount}/${texts.length} successfully classified`;
    console.log(successMessage);
    console.log(`⏱️ Total time: ${processingTime}ms (avg: ${avgTime}ms/item)`);

    // Send completion notification
    sendProgressUpdate(sessionId, {
      type: 'completed',
      total: texts.length,
      successful: successCount,
      successRate: ((successCount / results.length) * 100).toFixed(1),
      totalTime: processingTime,
      mode
    });

    // Write final JSON and end response
    res.end(JSON.stringify({
      success: true,
      mode,
      processed: results.length,
      successful: successCount,
      successRate: ((successCount / results.length) * 100).toFixed(1),
      llmEnabled: classifier.enabled,
      processingTime,
      averageTime: avgTime,
      results
    }));

  } catch (error) {
    console.error('Error processing Google Sheet:', error);
    // If headers already sent (chunked), just end
    if (res.headersSent) {
      res.end(JSON.stringify({ error: 'Failed to process sheet', details: error.message }));
    } else {
      res.status(500).json({
        error: 'Failed to process sheet',
        details: error.message
      });
    }
  }
});

/**
 * API endpoint to validate extracted locations
 */
app.post('/api/validate', async (req, res) => {
  try {
    const { text, location, apiKey } = req.body;

    if (!text) {
      return res.status(400).json({ error: 'Text is required' });
    }

    // Get LLM extractor (user key or default)
    const llmExtractor = getLLMExtractor(apiKey);

    if (!llmExtractor.enabled) {
      return res.status(400).json({
        error: 'LLM validation not available',
        details: 'OpenAI API key not configured'
      });
    }

    const validation = await llmExtractor.validateLocation(text, location);

    res.json({
      success: true,
      validation
    });

  } catch (error) {
    console.error('Error validating:', error);
    res.status(500).json({
      error: 'Failed to validate',
      details: error.message
    });
  }
});

/**
 * API endpoint to get system status
 */
app.get('/api/status', (req, res) => {
  res.json({
    status: 'ok',
    version: '5.0',
    parser: 'location-parser-v5',
    modes: ['location', 'sentiment', 'category'],
    features: {
      locationExtraction: true,
      sentimentClassification: true,
      categoryClassification: true,
      conservativeExtraction: true,
      llmValidation: defaultLLMExtractor.enabled,
      twoPassSystem: true,
      blacklistEnabled: true,
      userProvidedApiKey: true,
      multiModeSupport: true
    },
    cache: defaultLLMExtractor.getCacheStats()
  });
});

/**
 * Health check endpoint
 */
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    version: '5.0',
    llmEnabled: defaultLLMExtractor.enabled,
    supportsUserApiKey: true
  });
});

/**
 * Serve the web interface
 */
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

// Start server
app.listen(PORT, () => {
  console.log(`Philippine Location Parser v5 Server running on port ${PORT}`);
  console.log(`Web interface: http://localhost:${PORT}`);
  console.log(`\nMode: BRING YOUR OWN API KEY`);
  console.log(`  ⚠️  Users MUST provide their own OpenAI API key`);
  console.log(`  ⚠️  Server fallback key is DISABLED`);
  console.log(`\nFeatures:`);
  console.log(`  - LLM-First extraction system (${OPENAI_MODEL})`);
  console.log(`  - Per-user API key support`);
  console.log(`  - Direct location extraction with cascading inference`);
  console.log(`\nAPI endpoints:`);
  console.log(`  - POST /api/batch-parse`);
  console.log(`  - POST /api/parse-text`);
  console.log(`  - POST /api/process-google-sheet`);
  console.log(`  - POST /api/validate`);
  console.log(`  - GET /api/status`);
});
