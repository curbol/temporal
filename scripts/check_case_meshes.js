#!/usr/bin/env node
/**
 * Check that every STL in cases/ is a closed, consistently oriented solid that faces
 * outward, which is what a print service's file check asks for.
 *
 * A mesh is closed and consistently oriented when every edge a triangle walks from
 * one vertex to another is walked exactly once in the opposite direction by one
 * other triangle. Vertices are matched by their exact coordinates, so two corners
 * a hair apart count as a gap, as they do at the print service.
 */

const fs = require('fs');
const { globSync } = require('glob');

function readTriangles(file) {
  const buffer = fs.readFileSync(file);
  const count = buffer.length >= 84 ? buffer.readUInt32LE(80) : -1;

  if (buffer.length !== 84 + 50 * count) {
    throw new Error('not a binary STL');
  }

  const triangles = [];
  for (let t = 0; t < count; t++) {
    const vertexOffset = 84 + 50 * t + 12;
    triangles.push([0, 1, 2].map((k) =>
      [0, 1, 2].map((axis) => buffer.readFloatLE(vertexOffset + 12 * k + 4 * axis))));
  }
  return triangles;
}

function meshProblems(triangles) {
  const edgeUses = new Map();
  let sixTimesVolume = 0;

  for (const [a, b, c] of triangles) {
    const keys = [a, b, c].map((v) => v.join(','));
    for (let k = 0; k < 3; k++) {
      const edge = `${keys[k]}>${keys[(k + 1) % 3]}`;
      edgeUses.set(edge, (edgeUses.get(edge) || 0) + 1);
    }
    sixTimesVolume += a[0] * (b[1] * c[2] - b[2] * c[1])
      - a[1] * (b[0] * c[2] - b[2] * c[0])
      + a[2] * (b[0] * c[1] - b[1] * c[0]);
  }

  let badEdges = 0;
  for (const [edge, uses] of edgeUses) {
    const [from, to] = edge.split('>');
    if (uses !== 1 || edgeUses.get(`${to}>${from}`) !== 1) badEdges++;
  }

  const problems = [];
  if (badEdges > 0) problems.push(`${badEdges} edges not shared by exactly two opposing triangles`);
  if (sixTimesVolume <= 0) problems.push('faces point inward');
  return problems;
}

function main() {
  const files = globSync('cases/**/*.stl').sort();

  if (files.length === 0) {
    console.error('Error: no STLs found in cases/');
    process.exit(1);
  }

  const broken = [];

  for (const file of files) {
    try {
      meshProblems(readTriangles(file)).forEach((problem) => broken.push(`${file}: ${problem}`));
    } catch (error) {
      broken.push(`${file}: ${error.message}`);
    }
  }

  if (broken.length > 0) {
    console.error('Error: case STLs are not closed solids:');
    broken.forEach(entry => console.error(`  ${entry}`));
    process.exit(1);
  }

  console.log(`✓ All ${files.length} case STLs are closed solids`);
}

main();
