"use strict";
const {need,numberPoint,equalPoint}=require("./wire.cjs");
const {savedGrid}=require("./saved-grid-projection.cjs");

// This inverts the adapter's declared projection, not a guessed stock screen transform.
/**
 * @param {object} map
 * @param {{flipY?: boolean}} options
 */
function createMapTransform(map,{flipY}={}) {
    const grid=savedGrid(map);
    need(typeof flipY==="boolean" && grid && grid.width*grid.height<=1_000_000,"Unusable map projection");
    const {minX,minY,maxX,maxY,resolution,width,height,widthCm,heightCm}=grid;
    const size=Object.freeze({x:widthCm,y:heightCm});
    const inside=p=>p && p.x>=minX && p.x<maxX && p.y>=minY && p.y<maxY &&
        (p.x-minX)/resolution<width && (p.y-minY)/resolution<height;
    const row=y=>flipY ? size.y-1-y : y;
    function toNative(p) {
        need(p && Number.isFinite(p.x) && Number.isFinite(p.y) && p.x>=0 && p.x<=size.x-1 && p.y>=0 && p.y<=size.y-1,"Point outside admitted map");
        const point={x:minX+p.x/100,y:minY+row(p.y)/100};
        const encoded=numberPoint(point);
        need(inside(point) && inside(encoded),"Native point outside admitted map");
        return encoded;
    }
    function toDisplay(p) {
        // Neither wire conversion nor display rounding may snap an exterior point onto the map.
        need(inside(p),"Native point outside admitted map");
        p=numberPoint(p);
        need(inside(p),"Native point outside admitted map");
        const x=Math.round((p.x-minX)*100), y=Math.round((p.y-minY)*100);
        need(x>=0 && x<size.x && y>=0 && y<size.y,"Native point outside admitted map");
        return {x,y:row(y)};
    }
    return {size,toNative,toDisplay};
}

function rectanglePoints(points) {
    need(Array.isArray(points) && points.length===4,"Expected four rectangle corners");
    const p=Array.from(points,numberPoint);
    /** @param {{x: number, y: number}[]} points */
    function isPerimeter([a,b,c,d]) {
        const horizontal=a.y===b.y && b.x===c.x && c.y===d.y && d.x===a.x;
        const vertical=a.x===b.x && b.y===c.y && c.x===d.x && d.y===a.y;
        return (horizontal || vertical) && !equalPoint(a,b) && !equalPoint(b,c) && !equalPoint(c,d) && !equalPoint(d,a);
    }
    // Float32 conversion must neither turn a skewed input into a rectangle
    // nor collapse a valid input perimeter to a line or point.
    need(isPerimeter(points) && isPerimeter(p),"Expected a nondegenerate axis-aligned perimeter");
    return p; // preserve traversal; no guessed reordering
}

// Valetudo sends either a line or a four-corner perimeter. Check the
// actual float32 coordinates before replacing restrictions or starting a job.
function validBoundary(points, count) {
    if (!Array.isArray(points) || points.length !== count || ![2, 4].includes(count)) {
        return false;
    }
    const vertices = [];
    for (const p of points) {
        if (!Number.isFinite(p?.PointX) || !Number.isFinite(p?.PointY)) {
            return false;
        }
        const x = Math.fround(p.PointX);
        const y = Math.fround(p.PointY);
        if (!Number.isFinite(x) || !Number.isFinite(y) || Math.hypot(x - 1100, y - 1100) <= 1 ||
            vertices.some(v => v.x === x && v.y === y)) {
            return false;
        }
        vertices.push({x: x, y: y});
    }
    if (count === 2) {
        return true;
    }

    const turn = (a, b, c) => Math.sign((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x));
    const turns = vertices.map((v, i) => turn(v, vertices[(i + 1) % 4], vertices[(i + 2) % 4]));
    // A simple quadrilateral has at most one reflex corner.
    return !turns.includes(0) && turns.reduce((sum, value) => sum + value, 0) !== 0;
}

module.exports = {createMapTransform, rectanglePoints, validBoundary};
