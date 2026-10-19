#!/usr/bin/env node
/**
 * Convert an SVG into an Ergogen JavaScript footprint, by way of svg2mod and
 * KiCad's .kicad_mod format.
 *
 * Requires svg2mod on PATH (pip install svg2mod). No make target runs this, so
 * `make deps` does not install it.
 *
 * Usage:
 *   node scripts/convert_svg_to_footprint.js <input.svg> <output.js> [name]
 *
 * Example:
 *   node scripts/convert_svg_to_footprint.js assets/brain.svg ergogen/footprints/ceoloide/brain.js brain
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const os = require('os');

// Lower values give smoother curves and larger files.
const DEFAULT_PRECISION = 0.25;

function convertSvgToKicad(svgPath, tempKicadPath, name, precision = DEFAULT_PRECISION) {
  console.log(`Converting SVG to KiCad format...`);
  console.log(`Using precision: ${precision} (lower = smoother)`);

  try {
    execFileSync(
      'svg2mod',
      ['-i', svgPath, '--force', 'F.SilkS', '-o', tempKicadPath, '--format', 'pretty', '--name', name, '-p', String(precision), '-c'],
      { stdio: 'inherit' }
    );

    // svg2mod adds .kicad_mod extension
    return `${tempKicadPath}.kicad_mod`;
  } catch (error) {
    console.error('Error running svg2mod:', error.message);
    process.exit(1);
  }
}

function extractPolygons(content) {
  const polygons = [];

  // Tracks nesting so each fp_poly is taken to its own closing paren.
  let depth = 0;
  let currentPoly = '';
  let inPoly = false;

  for (let i = 0; i < content.length; i++) {
    const char = content[i];

    if (content.substring(i, i + 8) === '(fp_poly') {
      inPoly = true;
      currentPoly = '';
      depth = 0;
    }

    if (inPoly) {
      currentPoly += char;

      if (char === '(') depth++;
      if (char === ')') depth--;

      if (depth === 0 && currentPoly.length > 0) {
        const layerMatch = currentPoly.match(/\(layer\s+([^)]+)\)/);
        const layer = layerMatch ? layerMatch[1] : 'F.SilkS';

        const widthMatch = currentPoly.match(/\(width\s+([\d.]+)\)/);
        const width = widthMatch ? widthMatch[1] : '0';

        const pointRegex = /\(xy\s+([-\d.]+)\s+([-\d.]+)\)/g;
        const points = [];
        let pointMatch;
        while ((pointMatch = pointRegex.exec(currentPoly)) !== null) {
          points.push([pointMatch[1], pointMatch[2]]);
        }

        if (points.length > 0) {
          polygons.push({ layer, width, points });
        }

        inPoly = false;
        currentPoly = '';
      }
    }
  }

  return polygons;
}

function generateJsFootprint(kicadContent, svgPath, name) {
  const polygons = extractPolygons(kicadContent);

  const displayName = name.charAt(0).toUpperCase() + name.slice(1);
  const svgRelPath = path.relative(process.cwd(), svgPath);

  let jsOutput = `// ${displayName} silkscreen artwork
// Converted from ${svgRelPath} using svg2mod
//
// Params:
//   side: F or B (default: F)
//   reversible: if true, adds mirrored version on opposite side (default: false)
//   add_keepout: if true, adds keepout zone to prevent copper pour (default: false)

module.exports = {
  params: {
    designator: "G",
    side: "F",
    reversible: false,
    add_keepout: false
  },
  body: (p) => {
    // Simple UUID generator for keepout zones
    const generate_uuid = (seed) => {
      let hash = 0;
      for (let i = 0; i < seed.length; i++) {
        const char = seed.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash = hash & hash; // Convert to 32-bit integer
      }
      // A 32-bit hash left-padded to 32 hex digits leaves every field but the last
      // reading zeros, so two seeds differing late collide outright. Mix four
      // rotations of it instead, one per field.
      const word = (n) => (Math.imul(hash ^ n, 0x45d9f3b) >>> 0).toString(16).padStart(8, '0');
      const hex = word(1) + word(2) + word(3) + word(4);
      return \`\${hex.substring(0, 8)}-\${hex.substring(8, 12)}-\${hex.substring(12, 16)}-\${hex.substring(16, 20)}-\${hex.substring(20, 32)}\`;
    };

    // Parse position and rotation from p.at string
    const parseAt = (at_str) => {
      const match = at_str.match(/\\(at\\s+([-\\d.]+)\\s+([-\\d.]+)(?:\\s+([-\\d.]+))?\\)/);
      if (!match) return { x: 0, y: 0, r: 0 };
      return {
        x: parseFloat(match[1]),
        y: parseFloat(match[2]),
        r: match[3] ? parseFloat(match[3]) : 0
      };
    };

    // Transform polygon coordinates to absolute board coordinates
    // Zones always use absolute coordinates, even when embedded in footprints
    const transformPolygon = (polygon_str, x, y, r) => {
      const cos_r = Math.cos(r * Math.PI / 180);
      const sin_r = Math.sin(r * Math.PI / 180);

      return polygon_str.replace(/\\(xy\\s+([-\\d.]+)\\s+([-\\d.]+)\\)/g, (match, px, py) => {
        const fpx = parseFloat(px);
        const fpy = parseFloat(py);

        // Apply rotation then translation
        const rx = fpx * cos_r - fpy * sin_r + x;
        const ry = fpx * sin_r + fpy * cos_r + y;

        return \`(xy \${rx} \${ry})\`;
      });
    };

    // Define all polygon points
    const polygons_data = [
`;

  polygons.forEach((poly, i) => {
    jsOutput += `      {
        width: ${poly.width},
        points: \`
${poly.points.map(([x, y]) => `          (xy ${x} ${y})`).join('\n')}
        \`
      },
`;
  });

  jsOutput += `    ];

    // Build footprint polygons for each side
    let front_polys = '';
    let back_polys = '';

    polygons_data.forEach(poly => {
      front_polys += \`
    (fp_poly
      (pts
        \${poly.points}
      )
      (layer "\${p.side}.SilkS")
      (width \${poly.width})
    )\`;

      back_polys += \`
    (fp_poly
      (pts
        \${poly.points}
      )
      (layer "\${p.side === 'F' ? 'B' : 'F'}.SilkS")
      (width \${poly.width})
    )\`;
    });


    // Build the footprint
    let footprint = \`
  (footprint "${name}" (layer "\${p.side}.Cu")
    \${p.at}
    (attr virtual)
    (descr "${displayName} silkscreen artwork")
    (tags svg2mod)
    (fp_text reference "\${p.ref}" (at 0 0) (layer "\${p.side}.SilkS") hide
      (effects (font (size 1.524 1.524) (thickness 0.3048)))
    )
    (fp_text value "G***" (at 0 0) (layer "\${p.side}.SilkS") hide
      (effects (font (size 1.524 1.524) (thickness 0.3048)))
    )
\`;

    // Add polygons based on reversible setting
    if (p.reversible) {
      footprint += front_polys + back_polys;
    } else {
      footprint += front_polys;
    }

    // Add keepout zone if requested. One zone per polygon, so artwork made of
    // several disconnected shapes is covered in full.
    if (p.add_keepout) {
      const pos = parseAt(p.at);
      const rotation = p.r || pos.r;

      polygons_data.forEach((polygon, index) => {
        const zone_points = transformPolygon(polygon.points, pos.x, pos.y, -rotation);

        footprint += \`
    (zone
      (net 0)
      (net_name "")
      (layers "F.Cu" "B.Cu")
      (uuid "\${generate_uuid(p.ref + '-${name}-keepout-' + index)}")
      (hatch edge 0.508)
      (keepout
        (tracks not_allowed)
        (vias not_allowed)
        (pads not_allowed)
        (copperpour not_allowed)
        (footprints allowed)
      )
      (polygon
        (pts
\${zone_points}
        )
      )
    )\`;
      });
    }

    footprint += \`
  )\`;

    return footprint;
  }
};
`;

  return jsOutput;
}

function main() {
  const args = process.argv.slice(2);

  if (args.length < 2) {
    console.log('Usage: convert_svg_to_footprint.js <input.svg> <output.js> [name] [precision]');
    console.log('');
    console.log('Arguments:');
    console.log('  input.svg   Path to input SVG file');
    console.log('  output.js   Path to output JavaScript footprint file');
    console.log('  name        Optional name for the footprint (defaults to basename of output file)');
    console.log(`  precision   Optional precision for curve smoothness (default: ${DEFAULT_PRECISION}, lower = smoother)`);
    console.log('');
    console.log('Examples:');
    console.log('  node scripts/convert_svg_to_footprint.js assets/brain.svg ergogen/footprints/ceoloide/brain.js brain');
    console.log('  node scripts/convert_svg_to_footprint.js assets/brain.svg ergogen/footprints/ceoloide/brain.js brain 0.05');
    process.exit(1);
  }

  const svgPath = args[0];
  const outputPath = args[1];
  const name = args[2] || path.basename(outputPath, '.js');
  const precision = args[3] ? parseFloat(args[3]) : DEFAULT_PRECISION;

  if (!fs.existsSync(svgPath)) {
    console.error(`Error: input file not found: ${svgPath}`);
    process.exit(1);
  }

  const tempDir = os.tmpdir();
  const tempKicadPath = path.join(tempDir, `${name}_temp`);

  console.log(`Converting ${svgPath} to ${outputPath}...`);
  console.log(`Footprint name: ${name}`);
  console.log('');

  try {
    const kicadPath = convertSvgToKicad(svgPath, tempKicadPath, name, precision);

    const kicadContent = fs.readFileSync(kicadPath, 'utf8');

    const jsContent = generateJsFootprint(kicadContent, svgPath, name);

    const outputDir = path.dirname(outputPath);
    if (!fs.existsSync(outputDir)) {
      fs.mkdirSync(outputDir, { recursive: true });
    }
    fs.writeFileSync(outputPath, jsContent);

    if (fs.existsSync(kicadPath)) {
      fs.unlinkSync(kicadPath);
    }

    console.log('✓ Conversion complete!');
    console.log(`  Output: ${outputPath}`);

  } catch (error) {
    console.error('Error during conversion:', error.message);
    process.exit(1);
  }
}

if (require.main === module) {
  main();
}

module.exports = { generateJsFootprint, extractPolygons };
