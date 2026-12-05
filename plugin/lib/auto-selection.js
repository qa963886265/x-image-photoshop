"use strict";

const PROTOCOL = "jx-auto-selection-file-v1";
const PARTS = Object.freeze({ upper: [4, 17], lower: [5, 6, 8], dress: [7], clothes: [4, 5, 6, 7, 8, 17], head: [1, 2, 3, 11], shoes: [9, 10] });
const PART_LABELS = Object.freeze({ upper: "上衣", lower: "下装", dress: "连衣裙", clothes: "整套服装", head: "头部（含头发）", shoes: "鞋" });

function classifyReference(labels) {
  const counts = new Uint32Array(18);
  for (const value of labels) {
    if (value > 17) throw new Error("本地识别结果类别无效");
    counts[value]++;
  }
  const ranked = [["head", PARTS.head], ["upper", PARTS.upper], ["lower", PARTS.lower], ["dress", [7]], ["shoes", PARTS.shoes]]
    .map(([part, classes]) => ({ part, pixels: classes.reduce((sum, value) => sum + counts[value], 0) }))
    .sort((a, b) => b.pixels - a.pixels);
  const [first, second] = ranked;
  // Full-body model photos provide context without voting on the product category.
  const face = counts[11] >= labels.length * 0.001;
  const lowerBody = counts[5] + counts[6] + counts[9] + counts[10] + counts[12] + counts[13];
  if (face && lowerBody >= labels.length * 0.01) return null;
  return first.pixels >= labels.length * 0.03 && first.pixels >= second.pixels * 2 ? first.part : null;
}

function classifyOutfitReference(labels) {
  const counts = new Uint32Array(18);
  for (const value of labels) {
    if (value > 17) throw new Error("本地识别结果类别无效");
    counts[value]++;
  }
  const headPixels = PARTS.head.reduce((sum, value) => sum + counts[value], 0);
  const ranked = [["upper", PARTS.upper], ["lower", PARTS.lower], ["dress", PARTS.dress], ["shoes", PARTS.shoes]]
    .map(([part, classes]) => ({ part, pixels: classes.reduce((sum, value) => sum + counts[value], 0) }))
    .sort((a, b) => b.pixels - a.pixels);
  const [first, second] = ranked;
  // A portrait reference should be recognized as a head before full-body
  // context rules reject it as a garment-only image.
  if (headPixels >= labels.length * 0.03 && headPixels >= first.pixels) return "head";
  const face = counts[11] >= labels.length * 0.001;
  const lowerBody = counts[5] + counts[6] + counts[9] + counts[10] + counts[12] + counts[13];
  if (face && lowerBody >= labels.length * 0.01) return null;
  return first.pixels >= labels.length * 0.03 && first.pixels >= second.pixels * 1.5 ? first.part : null;
}

function resolveReferencePart(parts) {
  const known = [...new Set(parts.filter(Boolean))];
  if (known.includes("head")) return "head";
  if (known.length > 1) throw new Error("参考图包含不同类别，请保留同一类参考图，或手动选择要修的部位");
  if (known.length !== 1) throw new Error("未识别到明确的单品类别，请添加白底单品图或清晰的头部参考图，也可以手动选择部位");
  return known[0];
}

function resolveGarmentAssignments(referenceParts, firstImageIndex = 2) {
  if (!Array.isArray(referenceParts) || referenceParts.length < 1 || !Number.isInteger(firstImageIndex) || firstImageIndex < 2) {
    throw new Error("至少需要一张服装或头部参考图");
  }
  const supported = new Set(["upper", "lower", "dress", "shoes", "head"]);
  const assignments = [];
  for (let index = 0; index < referenceParts.length; index += 1) {
    const part = referenceParts[index];
    if (!supported.has(part)) {
      throw new Error(`图${firstImageIndex + index}未能明确识别头部或服装类别，请使用主体清晰可见的参考图后重试`);
    }
    let assignment = assignments.find((item) => item.part === part);
    if (!assignment) {
      assignment = { part, referenceIndexes: [] };
      assignments.push(assignment);
    }
    assignment.referenceIndexes.push(firstImageIndex + index);
  }
  return assignments;
}

function garmentReplacementPrompt(assignments, options = {}) {
  if (!Array.isArray(assignments) || !assignments.length) throw new Error("没有可用于自动框选的参考图");
  const imageNames = ["一", "二", "三", "四", "五", "六", "七"];
  const referenceName = (index) => `图${imageNames[index - 1] || index}`;
  if (options.replacedWholeDress) {
    const upperReferences = assignments.filter((item) => item.part === "upper")
      .flatMap((item) => item.referenceIndexes || []).map(referenceName).join("、");
    const lowerReferences = assignments.filter((item) => item.part === "lower")
      .flatMap((item) => item.referenceIndexes || []).map(referenceName).join("、");
    const headReferences = assignments.filter((item) => item.part === "head")
      .flatMap((item) => item.referenceIndexes || []).map(referenceName).join("、");
    const shoeReferences = assignments.filter((item) => item.part === "shoes")
      .flatMap((item) => item.referenceIndexes || []).map(referenceName).join("、");
    const replacement = [
      upperReferences ? `${upperReferences}的上衣` : "",
      lowerReferences ? `${lowerReferences}的下装` : ""
    ].filter(Boolean).join("和");
    const missingPart = !upperReferences ? "上衣" : !lowerReferences ? "下装" : "";
    const headEdit = headReferences ? `同时依据${headReferences}修复头部和发型。` : "";
    const shoeEdit = shoeReferences ? `鞋子替换为${shoeReferences}的鞋子。` : "保持鞋子不变。";
    return `将图一的整条连衣裙替换为${replacement}${missingPart ? `，自然补全与参考服装协调的${missingPart}` : ""}。还原参考服装的颜色、版型和细节，保持人物姿势、手臂和腿部不变。${headEdit}${shoeEdit}`;
  }
  const mapping = assignments.map((assignment) => {
    const sources = (assignment.referenceIndexes || []).map(referenceName).join("、");
    if (!sources) throw new Error("参考图对应关系无效");
    if (assignment.part === "head") {
      return `根据${sources}的头部参考，修复图一的头部（含头发），匹配脸型、五官、发型和发色，同时保留图一的头部角度、表情、光线及服装不变。`;
    }
    const garment = { upper: "上装", lower: "下装", dress: "连衣裙", shoes: "鞋子" }[assignment.part];
    if (!garment || !sources) throw new Error("服装参考图对应关系无效");
    const lengthInstruction = {
      upper: `若${sources}为长外套或大衣，衣摆长度以参考图为准，按人体轮廓自然延展，并保留衣摆以下未覆盖的下装和鞋子。`,
      lower: `裤长或裙长以${sources}为准；短款换成长款时，按参考图自然延展至对应长度，并保持鞋子不变。`,
      dress: `裙长以${sources}为准；短裙换成长裙时，自然延展裙摆至参考图对应长度，并保持鞋子不变。`,
      shoes: ""
    }[assignment.part];
    return `将图一的${garment}替换为${sources}的${garment}，保持${sources}的颜色和细节一致性。${lengthInstruction}`;
  });
  return mapping.join("\n");
}

function selectionPlan(labels, mapWidth, mapHeight, width, height, part, options = {}) {
  const selectedParts = Array.isArray(part) ? [...new Set(part)] : [part];
  if (!selectedParts.length || selectedParts.some((value) => !Object.prototype.hasOwnProperty.call(PARTS, value))) {
    throw new Error("请选择有效的识别区域");
  }
  if (![mapWidth, mapHeight, width, height].every(Number.isInteger) ||
      Math.min(mapWidth, mapHeight, width, height) < 1 ||
      mapWidth > 1024 || mapHeight > 1024 || labels.length !== mapWidth * mapHeight) throw new Error("识别结果尺寸无效");
  const wanted = new Set(selectedParts.flatMap((value) => PARTS[value]));
  const extendibleGarment = selectedParts.some((selectedPart) => ["upper", "lower", "dress"].includes(selectedPart));
  const headOnly = selectedParts.length === 1 && selectedParts[0] === "head";
  let headBottomLimit = mapHeight;
  if (headOnly) {
    let headLeft = mapWidth, headTop = mapHeight, headRight = 0;
    let faceTop = mapHeight, faceBottom = 0, faceCount = 0;
    for (let y = 0; y < mapHeight; y++) for (let x = 0; x < mapWidth; x++) {
      const value = labels[y * mapWidth + x];
      if (wanted.has(value)) {
        headLeft = Math.min(headLeft, x);
        headTop = Math.min(headTop, y);
        headRight = Math.max(headRight, x + 1);
      }
      if (value === 11) {
        faceTop = Math.min(faceTop, y);
        faceBottom = Math.max(faceBottom, y + 1);
        faceCount++;
      }
    }
    if (faceCount >= Math.max(4, mapWidth * mapHeight * 0.0001)) {
      const faceHeight = faceBottom - faceTop;
      const headWidth = headRight - headLeft;
      const faceAnchoredBottom = faceBottom + Math.ceil(faceHeight * 0.45);
      const maximumHeadHeight = Math.max(Math.ceil(faceHeight * 1.8), Math.ceil(headWidth * 1.15));
      headBottomLimit = Math.min(mapHeight, faceAnchoredBottom, headTop + maximumHeadHeight);
    } else if (headRight > headLeft && headTop < mapHeight) {
      const fallbackHeight = Math.max(Math.ceil((headRight - headLeft) * 1.2), Math.ceil(mapHeight * 0.1));
      headBottomLimit = Math.min(mapHeight, headTop + fallbackHeight);
    }
  }
  let left = mapWidth, top = mapHeight, right = 0, bottom = 0, extendedGarmentBottom = 0, count = 0;
  let dressLeft = mapWidth, dressTop = mapHeight, dressRight = 0, dressBottom = 0, dressCount = 0;
  let legLeft = mapWidth, legTop = mapHeight, legRight = 0, legBottom = 0, legCount = 0;
  let armLeft = mapWidth, armTop = mapHeight, armRight = 0, armBottom = 0, armCount = 0;
  let upperPixelCount = 0, upperBottom = 0;
  let faceTop = mapHeight, faceBottom = 0, faceCount = 0, lowerGarmentTop = mapHeight;
  for (let y = 0; y < mapHeight; y++) for (let x = 0; x < mapWidth; x++) {
    const value = labels[y * mapWidth + x];
    if (value > 17) throw new Error("本地识别结果类别无效");
    if (value === 7) {
      dressLeft = Math.min(dressLeft, x);
      dressTop = Math.min(dressTop, y);
      dressRight = Math.max(dressRight, x + 1);
      dressBottom = Math.max(dressBottom, y + 1);
      dressCount++;
    }
    if (PARTS.upper.includes(value)) {
      upperPixelCount++;
      upperBottom = Math.max(upperBottom, y + 1);
    }
    if ([12, 13].includes(value)) {
      legLeft = Math.min(legLeft, x);
      legTop = Math.min(legTop, y);
      legRight = Math.max(legRight, x + 1);
      legBottom = Math.max(legBottom, y + 1);
      legCount++;
    }
    if ([14, 15].includes(value)) {
      armLeft = Math.min(armLeft, x);
      armTop = Math.min(armTop, y);
      armRight = Math.max(armRight, x + 1);
      armBottom = Math.max(armBottom, y + 1);
      armCount++;
    }
    if (value === 11) {
      faceTop = Math.min(faceTop, y);
      faceBottom = Math.max(faceBottom, y + 1);
      faceCount++;
    }
    if ([5, 6, 8].includes(value)) lowerGarmentTop = Math.min(lowerGarmentTop, y);
    if (options.extendForReferenceLength && extendibleGarment && [5, 6, 8, 12, 13].includes(value)) {
      extendedGarmentBottom = Math.max(extendedGarmentBottom, y + 1);
    }
    if (!wanted.has(value) || (headOnly && y >= headBottomLimit)) continue;
    count++;
    left = Math.min(left, x); top = Math.min(top, y);
    right = Math.max(right, x + 1); bottom = Math.max(bottom, y + 1);
  }
  const minimumCount = Math.max(8, mapWidth * mapHeight * 0.0003);
  let fallbackBand = null;
  let fallbackBandLabels = null;
  let fallbackKind = "";
  const outfitSeparationGap = Math.max(3, Math.ceil(mapHeight * 0.015));
  const hasSeparateTopAndSkirt = upperPixelCount >= minimumCount && dressCount >= minimumCount &&
    dressTop > upperBottom + outfitSeparationGap;
  const canReplaceDress = selectedParts.some((value) => ["upper", "lower"].includes(value)) &&
    selectedParts.every((value) => ["upper", "lower", "head", "shoes"].includes(value)) &&
    dressCount >= minimumCount;
  const shouldReplaceWholeDress = canReplaceDress && !hasSeparateTopAndSkirt;
  if (selectedParts.includes("dress") && dressCount < minimumCount) {
    const outfitLabels = new Set([...PARTS.upper, ...PARTS.lower]);
    let outfitCount = 0;
    for (let y = 0; y < mapHeight; y++) for (let x = 0; x < mapWidth; x++) {
      const value = labels[y * mapWidth + x];
      if (!outfitLabels.has(value)) continue;
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x + 1);
      bottom = Math.max(bottom, y + 1);
      outfitCount++;
      wanted.add(value);
    }
    if (outfitCount < minimumCount) throw new Error("没有识别到该区域，请更换类别或手动框选");
    count += outfitCount;
    fallbackKind = "outfit";
  } else if (hasSeparateTopAndSkirt && selectedParts.includes("lower")) {
    left = Math.min(left, dressLeft);
    top = Math.min(top, dressTop);
    right = Math.max(right, dressRight);
    bottom = Math.max(bottom, dressBottom);
    count += dressCount;
    wanted.add(7);
    fallbackBand = { top: dressTop, bottom: dressBottom };
    fallbackBandLabels = new Set([7]);
    fallbackKind = "separate-outfit";
  } else if (shouldReplaceWholeDress) {
    left = Math.min(left, dressLeft);
    top = Math.min(top, dressTop);
    right = Math.max(right, dressRight);
    bottom = Math.max(bottom, dressBottom);
    count += dressCount;
    wanted.add(7);
    fallbackBand = { top: dressTop, bottom: dressBottom };
    fallbackBandLabels = new Set([7]);
    fallbackKind = "dress";
  } else if (count < minimumCount) {
    const canUseLegsForLower = selectedParts.length === 1 && selectedParts[0] === "lower" && legCount >= minimumCount;
    const canUseLegsForShoes = selectedParts.length === 1 && selectedParts[0] === "shoes" && legCount >= minimumCount;
    const canUseArmsForUpper = selectedParts.length === 1 && selectedParts[0] === "upper" &&
      armCount >= minimumCount && (faceCount > 0 || lowerGarmentTop < mapHeight);

    if (canUseLegsForLower) {
      left = legLeft;
      top = legTop;
      right = legRight;
      bottom = legBottom;
      count = legCount;
      wanted.add(12);
      wanted.add(13);
      fallbackKind = "legs";
    } else if (canUseLegsForShoes) {
      const bandTop = legTop + Math.floor((legBottom - legTop) * 0.84);
      left = mapWidth;
      right = 0;
      count = 0;
      for (let y = bandTop; y < legBottom; y++) for (let x = legLeft; x < legRight; x++) {
        if (![12, 13].includes(labels[y * mapWidth + x])) continue;
        left = Math.min(left, x);
        right = Math.max(right, x + 1);
        count++;
      }
      top = bandTop;
      bottom = legBottom;
      wanted.add(12);
      wanted.add(13);
      fallbackBand = { top: bandTop, bottom: legBottom };
      fallbackBandLabels = new Set([12, 13]);
      fallbackKind = "feet";
    } else if (canUseArmsForUpper) {
      const faceHeight = faceBottom > faceTop ? faceBottom - faceTop : 0;
      const bandTop = faceHeight ? Math.max(armTop, faceBottom - Math.ceil(faceHeight * 0.15)) : armTop;
      const bandBottom = lowerGarmentTop > bandTop
        ? lowerGarmentTop
        : Math.min(armBottom, bandTop + Math.ceil(mapHeight * 0.3));
      left = mapWidth;
      right = 0;
      count = 0;
      for (let y = bandTop; y < bandBottom; y++) for (let x = armLeft; x < armRight; x++) {
        if (![14, 15].includes(labels[y * mapWidth + x])) continue;
        left = Math.min(left, x);
        right = Math.max(right, x + 1);
        count++;
      }
      top = bandTop;
      bottom = bandBottom;
      wanted.add(14);
      wanted.add(15);
      fallbackBand = { top: bandTop, bottom: bandBottom };
      fallbackBandLabels = new Set([14, 15]);
      fallbackKind = "torso";
    }
    if (count < minimumCount) throw new Error("没有识别到该区域，请更换类别或手动框选");
  }
  const needsAnkleLength = selectedParts.includes("lower") || selectedParts.includes("dress");
  const upperOnly = selectedParts.includes("upper") && !needsAnkleLength;
  const targetUpperHeight = bottom - top;
  const upperToLegHeight = extendedGarmentBottom - top;
  const shortTargetUpper = upperOnly && upperToLegHeight > 0 &&
    targetUpperHeight / upperToLegHeight < 0.3;
  const extendUpperThroughBody = options.extendUpperToLegs || shortTargetUpper;
  const upperNeckPadding = selectedParts.includes("upper") ? Math.ceil(mapHeight * 0.025) : 0;
  const targetTop = Math.max(0, top - upperNeckPadding);
  const targetBottom = fallbackKind === "dress"
    ? bottom
    : needsAnkleLength
    ? Math.max(bottom, extendedGarmentBottom)
    : upperOnly && fallbackKind !== "dress" && extendedGarmentBottom > bottom
    ? extendUpperThroughBody
      ? extendedGarmentBottom
      : Math.ceil((bottom + extendedGarmentBottom) / 2)
    : bottom;
  const target = { left: Math.floor(left * width / mapWidth), top: Math.floor(targetTop * height / mapHeight),
    right: Math.ceil(right * width / mapWidth), bottom: Math.ceil(targetBottom * height / mapHeight) };
  const targetWidth = target.right - target.left, targetHeight = target.bottom - target.top;
  const margin = headOnly
    ? Math.round(Math.max(targetWidth, targetHeight) * 0.12)
    : Math.max(8, Math.round(Math.max(targetWidth, targetHeight) * 0.06)) + 8;
  const ratios = headOnly ? [[1, 1]] : [[9, 16], [2, 3], [1, 1], [3, 4], [4, 3]];
  const candidates = ratios.flatMap(([rw, rh]) => {
    const required = Math.ceil(Math.max(targetWidth / rw, targetHeight / rh));
    const available = Math.floor(Math.min(width / rw, height / rh));
    if (required > available) return [];
    const scale = Math.min(available, Math.ceil(Math.max((targetWidth + 2 * margin) / rw, (targetHeight + 2 * margin) / rh)));
    return [{ width: rw * scale, height: rh * scale, ratio: `${rw}:${rh}` }];
  });
  candidates.sort((a, b) => a.width * a.height - b.width * b.height);
  if (!candidates.length) throw new Error("完整区域放不进画布内的 9:16、2:3、1:1、3:4 或 4:3 选区，请先扩展画布或手动框选");
  const { width: cropWidth, height: cropHeight, ratio } = candidates[0];
  if (cropWidth * cropHeight > 12 * 1024 * 1024) throw new Error("自动修图区域过大，请先缩小文档后重试");
  const x = Math.max(0, Math.min(width - cropWidth, Math.round((target.left + target.right - cropWidth) / 2)));
  const y = Math.max(0, Math.min(height - cropHeight, Math.round((target.top + target.bottom - cropHeight) / 2)));
  const bounds = { left: x, top: y, right: x + cropWidth, bottom: y + cropHeight, width: cropWidth, height: cropHeight };
  if (bounds.left > target.left || bounds.top > target.top || bounds.right < target.right || bounds.bottom < target.bottom) throw new Error("无法完整框住该区域，请手动框选");
  // Expand protection by two parsing pixels. Hair and face always win over clothes.
  const protection = new Uint8Array(mapWidth * mapHeight);
  if (part !== "head") for (let py = 0; py < mapHeight; py++) for (let px = 0; px < mapWidth; px++) {
    if (![1, 2, 3, 11].includes(labels[py * mapWidth + px])) continue;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) {
      if (px + dx >= 0 && px + dx < mapWidth && py + dy >= 0 && py + dy < mapHeight) protection[(py + dy) * mapWidth + px + dx] = 1;
    }
  }
  const bytes = new Uint8Array(cropWidth * cropHeight);
  for (let py = 0; py < cropHeight; py++) {
    const row = Math.min(mapHeight - 1, Math.floor((y + py + 0.5) * mapHeight / height));
    for (let px = 0; px < cropWidth; px++) {
      const col = Math.min(mapWidth - 1, Math.floor((x + px + 0.5) * mapWidth / width));
      const label = labels[row * mapWidth + col];
      const insideFallbackBand = !fallbackBand || !fallbackBandLabels.has(label) ||
        (row >= fallbackBand.top && row < fallbackBand.bottom);
      if (wanted.has(label) && insideFallbackBand && (!headOnly || row < headBottomLimit) &&
          (selectedParts.includes("head") || !protection[row * mapWidth + col])) {
        bytes[py * cropWidth + px] = 255;
      }
    }
  }
  return { bounds, target, ratio, replacedWholeDress: fallbackKind === "dress",
    part: selectedParts.length === 1 ? selectedParts[0] : selectedParts,
    parts: selectedParts, mask: { bytes, width: cropWidth, height: cropHeight, bounds } };
}

function garmentSelectionPlans(labels, mapWidth, mapHeight, width, height) {
  const plans = [];
  for (const part of ["upper", "lower", "dress"]) {
    try {
      plans.push(selectionPlan(labels, mapWidth, mapHeight, width, height, part));
    } catch (error) {
      if (!/没有识别到该区域/.test(String(error && error.message || error))) throw error;
    }
  }
  if (!plans.length) throw new Error("没有识别到上衣、下装或连衣裙，请更换图片后重试");
  return plans;
}

function featherMaskInward(source, width, height) {
  if (!source || source.length !== width * height || !Number.isInteger(width) || !Number.isInteger(height)) {
    throw new Error("服装蒙版尺寸无效");
  }
  const kernel = [1, 4, 10, 20, 31, 40, 44, 40, 31, 20, 10, 4, 1];
  const horizontal = new Uint8Array(source.length);
  const softened = new Uint8Array(source.length);
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      let total = 0;
      for (let offset = -6; offset <= 6; offset += 1) {
        const sampleX = Math.max(0, Math.min(width - 1, x + offset));
        total += source[row + sampleX] * kernel[offset + 6];
      }
      horizontal[row + x] = Math.round(total / 256);
    }
  }
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      let total = 0;
      for (let offset = -6; offset <= 6; offset += 1) {
        const sampleY = Math.max(0, Math.min(height - 1, y + offset));
        total += horizontal[sampleY * width + x] * kernel[offset + 6];
      }
      softened[row + x] = source[row + x] ? Math.min(source[row + x], Math.round(total / 256)) : 0;
    }
  }
  return softened;
}

function featherMaskPercent(source, width, height, percent = 0.05) {
  if (!source || source.length !== width * height || !Number.isInteger(width) || !Number.isInteger(height) ||
      !Number.isFinite(percent) || percent < 0 || percent > 1) {
    throw new Error("服装蒙版尺寸或羽化比例无效");
  }
  const radius = Math.max(1, Math.round(Math.min(width, height) * percent));
  const horizontal = new Uint8Array(source.length);
  const output = new Uint8Array(source.length);
  const diameter = radius * 2 + 1;
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    let sum = 0;
    for (let dx = -radius; dx <= radius; dx += 1) {
      if (dx >= 0 && dx < width) sum += source[row + dx];
    }
    for (let x = 0; x < width; x += 1) {
      horizontal[row + x] = Math.round(sum / diameter);
      const leaving = x - radius;
      const entering = x + radius + 1;
      if (leaving >= 0) sum -= source[row + leaving];
      if (entering < width) sum += source[row + entering];
    }
  }
  for (let x = 0; x < width; x += 1) {
    let sum = 0;
    for (let dy = -radius; dy <= radius; dy += 1) {
      if (dy >= 0 && dy < height) sum += horizontal[dy * width + x];
    }
    for (let y = 0; y < height; y += 1) {
      const index = y * width + x;
      output[index] = source[index] ? Math.round(sum / diameter) : 0;
      const leaving = y - radius;
      const entering = y + radius + 1;
      if (leaving >= 0) sum -= horizontal[leaving * width + x];
      if (entering < height) sum += horizontal[entering * width + x];
    }
  }
  return { bytes: output, radius, percent };
}

function decontaminateGarmentEdge(rgba, mask, width, height, radius = 5) {
  if (!rgba || rgba.length !== width * height * 4 || !mask || mask.length !== width * height) {
    throw new Error("服装边缘颜色数据无效");
  }
  const radiusSquared = radius * radius;
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const index = y * width + x;
    if (mask[index] === 0 || mask[index] === 255) continue;
    let nearest = -1;
    let nearestDistance = radiusSquared + 1;
    for (let dy = -radius; dy <= radius; dy += 1) {
      const sampleY = y + dy;
      if (sampleY < 0 || sampleY >= height) continue;
      for (let dx = -radius; dx <= radius; dx += 1) {
        const distance = dx * dx + dy * dy;
        if (distance >= nearestDistance) continue;
        const sampleX = x + dx;
        if (sampleX < 0 || sampleX >= width) continue;
        const sampleIndex = sampleY * width + sampleX;
        if (mask[sampleIndex] !== 255) continue;
        nearest = sampleIndex;
        nearestDistance = distance;
      }
    }
    if (nearest < 0) continue;
    for (let channel = 0; channel < 3; channel += 1) {
      rgba[index * 4 + channel] = rgba[nearest * 4 + channel];
    }
  }
  return rgba;
}

function refineGarmentMatte(pixels, components, binaryMask, alphaMask, width, height, radius = 6) {
  if (!pixels || ![3, 4].includes(components) || pixels.length < width * height * components ||
      !binaryMask || binaryMask.length !== width * height || !alphaMask || alphaMask.length !== width * height) {
    throw new Error("服装边缘抠图数据无效");
  }
  const interior = new Uint8Array(binaryMask.length);
  for (let y = 1; y < height - 1; y += 1) for (let x = 1; x < width - 1; x += 1) {
    const index = y * width + x;
    if (binaryMask[index] !== 255) continue;
    let solid = true;
    for (let dy = -1; dy <= 1 && solid; dy += 1) for (let dx = -1; dx <= 1; dx += 1) {
      if (binaryMask[(y + dy) * width + x + dx] !== 255) { solid = false; break; }
    }
    if (solid) interior[index] = 1;
  }

  const radiusSquared = radius * radius;
  for (let y = 0; y < height; y += 1) for (let x = 0; x < width; x += 1) {
    const index = y * width + x;
    if (binaryMask[index] !== 255 || alphaMask[index] === 0 || alphaMask[index] === 255) continue;
    let foreground = -1, background = -1;
    let foregroundDistance = radiusSquared + 1, backgroundDistance = radiusSquared + 1;
    for (let dy = -radius; dy <= radius; dy += 1) {
      const sampleY = y + dy;
      if (sampleY < 0 || sampleY >= height) continue;
      for (let dx = -radius; dx <= radius; dx += 1) {
        const distance = dx * dx + dy * dy;
        if (distance > radiusSquared) continue;
        const sampleX = x + dx;
        if (sampleX < 0 || sampleX >= width) continue;
        const sampleIndex = sampleY * width + sampleX;
        if (interior[sampleIndex] && distance < foregroundDistance) {
          foreground = sampleIndex;
          foregroundDistance = distance;
        }
        if (binaryMask[sampleIndex] === 0 && distance < backgroundDistance) {
          background = sampleIndex;
          backgroundDistance = distance;
        }
      }
    }
    if (foreground < 0 || background < 0) continue;

    const pixelOffset = index * components;
    const foregroundOffset = foreground * components;
    const backgroundOffset = background * components;
    let dot = 0, lengthSquared = 0;
    for (let channel = 0; channel < 3; channel += 1) {
      const direction = pixels[foregroundOffset + channel] - pixels[backgroundOffset + channel];
      dot += (pixels[pixelOffset + channel] - pixels[backgroundOffset + channel]) * direction;
      lengthSquared += direction * direction;
    }
    if (lengthSquared < 900) continue;
    const estimate = dot / lengthSquared;
    if (estimate < -0.1 || estimate > 1.1) continue;
    const opacity = Math.max(0, Math.min(1, estimate));
    let residualSquared = 0;
    for (let channel = 0; channel < 3; channel += 1) {
      const expected = pixels[backgroundOffset + channel] + opacity *
        (pixels[foregroundOffset + channel] - pixels[backgroundOffset + channel]);
      const residual = pixels[pixelOffset + channel] - expected;
      residualSquared += residual * residual;
    }
    if (residualSquared > 60 * 60 * 3) continue;
    alphaMask[index] = Math.min(alphaMask[index], Math.round(opacity * 255));
  }
  return alphaMask;
}

// Local edit templates use the supplied references for identity or product details
// and keep the original crop as the authority for pose, perspective and lighting.
const REPAIR_DETAILS = Object.freeze({
  head: "仅修复图一的完整头部（含头发）。以头部参考图为准，还原同一模特的脸型、五官比例、发际线、发型和发色；保留图一的头部角度、视线、表情和颈部连接。保留自然毛孔、细碎发丝和肤色层次，发缘与背景自然过渡，避免磨皮、塑料感和硬边。保持身体、服装和配饰不变。",
  upper: "仅替换图一的上衣。以单品参考图为准，还原版型、领口、肩线、袖长、袖口、下摆、门襟、面料纹理及可辨认的纽扣、图案和标志。让衣料顺着图一的肩、手臂和姿势自然垂坠与起褶，保留头发和手在衣服前方的遮挡，保持下装和鞋不变。",
  lower: "仅替换图一的下装。以单品参考图为准，还原腰头、裤裆或裙身、腿型或裙摆、长度、口袋、接缝、裤脚及可辨认的纹理和图案。按图一的腰线、腿部姿势和视角还原贴合与褶皱，保持原有上衣和下装的遮挡顺序、双腿轮廓和鞋的位置。",
  shoes: "仅修复图一中可见的鞋。以单品参考图为准，还原鞋头、鞋面、材质、颜色、鞋带或扣件、鞋底厚度和可见纹路。匹配图一每只脚的朝向、位置和透视，保留原有裤脚遮挡和接地阴影，保持腿部和服装不变。",
  clothes: "仅替换图一中参考图对应的服装。还原整体廓形、领口、袖口、腰线、下摆、面料及可辨认的图案和标志。保留图一的身体比例、姿势以及各层衣物和头发、手的遮挡关系，使衣料自然贴合与垂坠。"
});

function defaultRepairPrompt(part) {
  if (!Object.prototype.hasOwnProperty.call(REPAIR_DETAILS, part)) throw new Error("未知识别区域");
  return [
    "图一是待修的裁切原图，后续图片只提供对应部位的参考。",
    REPAIR_DETAILS[part],
    "保持图一的构图、透视、光线、背景和选区内其他内容，画面四边与原图对齐，便于原位回贴。仅输出一张完整修复图，保持图一的宽高比。只还原参考图中可辨认的商品细节，不新增文字、标志或装饰。"
  ].join("\n");
}

function createLocalSelectionClient({ folder, textFormat, launch, decodeBase64, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) }) {
  async function parse(image, mode) {
    const id = "jx-segment-" + Date.now() + "-" + Math.random().toString(16).slice(2).padEnd(8, "0");
    const job = await folder.createFolder(id);
    const options = { format: textFormat };
    let response;
    try {
      const request = await job.createFile("request.json");
      await request.write(JSON.stringify({ protocol: PROTOCOL, image, mode }), options);
      // UXP creates the physical file on the first write.
      const ready = await job.createFile("ready");
      await ready.write(PROTOCOL, options);
      await launch();
      const deadline = Date.now() + 60000;
      while (Date.now() < deadline) {
        const output = (await job.getEntries()).find((entry) => entry.name === "response.json");
        if (output) {
          const text = await output.read(options);
          if (text.length > 500000) throw new Error("本地识别响应过大");
          response = JSON.parse(text);
          break;
        }
        await wait(250);
      }
    } finally {
      try {
        for (const entry of await job.getEntries()) {
          try { await entry.delete(); } catch (_) {}
        }
      } catch (_) {}
      try { await job.delete(); } catch (_) {}
    }
    if (!response) throw new Error("本地识别超时，请确认已允许启动识别程序后再试");
    if (response.protocol !== PROTOCOL) throw new Error("本地识别程序版本不匹配");
    if (response.error === "model_missing") throw new Error("未找到本地自动框选模型。请按插件说明配置自用模型，或手动框选");
    if (response.error) throw new Error("本地模型未能识别这张图，请重试或手动框选");
    if (mode === "reference" && Object.prototype.hasOwnProperty.call(response, "referencePart")) {
      const part = response.referencePart;
      if (part !== null && !Object.prototype.hasOwnProperty.call(PARTS, part)) throw new Error("本地参考图识别结果类别无效");
      return response;
    }
    if (response.width !== 512 || response.height !== 512 || typeof response.labels !== "string" || response.labels.length !== 349528) throw new Error("识别结果数据不完整");
    const labels = new Uint8Array(decodeBase64(response.labels));
    return { ...response, labels };
  }
  return {
    async classify(image) {
      const parsed = await parse(image, "reference");
      return parsed.labels ? classifyReference(parsed.labels) : parsed.referencePart;
    },
    async classifyOutfitReference(image) {
      const parsed = await parse(image, "reference");
      if (parsed.labels) return classifyOutfitReference(parsed.labels);
      return ["upper", "lower", "dress", "shoes", "head"].includes(parsed.referencePart) ? parsed.referencePart : null;
    },
    async detect(image, width, height, part, options = {}) {
      const parsed = await parse(image);
      return { ...selectionPlan(parsed.labels, parsed.width, parsed.height, width, height, part, options), inferenceMs: parsed.inferenceMs };
    },
    async detectGarments(image, width, height) {
      const parsed = await parse(image);
      return garmentSelectionPlans(parsed.labels, parsed.width, parsed.height, width, height)
        .map((plan) => ({ ...plan, inferenceMs: parsed.inferenceMs }));
    }
  };
}

module.exports = { PROTOCOL, PARTS, PART_LABELS, classifyReference, classifyOutfitReference, resolveReferencePart, resolveGarmentAssignments, garmentReplacementPrompt, selectionPlan, garmentSelectionPlans, featherMaskInward, featherMaskPercent, decontaminateGarmentEdge, refineGarmentMatte, defaultRepairPrompt, createLocalSelectionClient };
