/**
 * Safe JSON and JSONC parser/formatter
 */

export function stripJsonComments(jsonString: string): string {
  // 1. Remove single-line (// ...) and multi-line (/* ... */) comments
  // while preserving double-quoted JSON strings containing // or /*
  let insideString = false;
  let isEscaped = false;
  let withoutComments = '';

  for (let i = 0; i < jsonString.length; i++) {
    const char = jsonString[i];
    const nextChar = jsonString[i + 1];

    if (insideString) {
      withoutComments += char;
      if (char === '\\' && !isEscaped) {
        isEscaped = true;
      } else {
        if (char === '"' && !isEscaped) {
          insideString = false;
        }
        isEscaped = false;
      }
      continue;
    }

    if (char === '"') {
      insideString = true;
      withoutComments += char;
      continue;
    }

    // Check for comments
    if (char === '/' && nextChar === '/') {
      // Single-line comment: skip until newline
      const newlineIndex = jsonString.indexOf('\n', i + 2);
      if (newlineIndex === -1) {
        break;
      }
      i = newlineIndex - 1;
      continue;
    }

    if (char === '/' && nextChar === '*') {
      // Multi-line comment: skip until */
      const closingIndex = jsonString.indexOf('*/', i + 2);
      if (closingIndex === -1) {
        break;
      }
      i = closingIndex + 1;
      continue;
    }

    withoutComments += char;
  }

  // 2. Remove trailing commas before closing braces/brackets ONLY outside JSON strings
  insideString = false;
  isEscaped = false;
  let result = '';

  for (let i = 0; i < withoutComments.length; i++) {
    const char = withoutComments[i];

    if (insideString) {
      result += char;
      if (char === '\\' && !isEscaped) {
        isEscaped = true;
      } else {
        if (char === '"' && !isEscaped) {
          insideString = false;
        }
        isEscaped = false;
      }
      continue;
    }

    if (char === '"') {
      insideString = true;
      result += char;
      continue;
    }

    if (char === ',') {
      let j = i + 1;
      while (j < withoutComments.length && /\s/.test(withoutComments[j])) {
        j++;
      }
      if (withoutComments[j] === ']' || withoutComments[j] === '}') {
        continue;
      }
    }

    result += char;
  }

  return result;
}

export function parseJsonSafe<T = any>(content: string, defaultValue?: T): T {
  try {
    const sanitized = stripJsonComments(content);
    return JSON.parse(sanitized);
  } catch (err: any) {
    if (defaultValue !== undefined) {
      return defaultValue;
    }
    throw new Error(`Failed to parse JSON: ${err.message}`);
  }
}

export function stringifyJson(data: any): string {
  return JSON.stringify(data, null, 2) + '\n';
}
