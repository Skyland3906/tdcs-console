/**
 * 零依赖高分屏 HTML5 Canvas 实时双轴监测曲线（电流 μA & 电极阻抗 kΩ）
 */

import { DEVICE_SPEC, formatDurationMMSS } from './protocol.js';

export class TelemetryChart {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.points = []; // [{ t: elapsedSec, currentUa, impedanceKohm }]
    this.maxPoints = 600; // 最多保留 10 分钟（1Hz）滚动窗口

    this._resizeObserver = null;
    if (typeof ResizeObserver !== 'undefined' && canvas.parentElement) {
      this._resizeObserver = new ResizeObserver(() => this.draw());
      this._resizeObserver.observe(canvas.parentElement);
    }
    this.draw();
  }

  push(point) {
    this.points.push(point);
    if (this.points.length > this.maxPoints) {
      this.points.shift();
    }
    this.draw();
  }

  clear() {
    this.points = [];
    this.draw();
  }

  draw() {
    const canvas = this.canvas;
    if (!canvas) return;
    const parent = canvas.parentElement;
    const width = Math.max(260, parent ? parent.clientWidth : 520);
    const height = Math.max(210, parent ? Math.min(280, Math.max(210, Math.round(width * 0.44))) : 240);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);

    if (canvas.width !== Math.round(width * dpr) || canvas.height !== Math.round(height * dpr)) {
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
    }

    const ctx = this.ctx;
    ctx.save();
    ctx.scale(dpr, dpr);
    ctx.clearRect(0, 0, width, height);

    const pad = { top: 24, right: 48, bottom: 28, left: 50 };
    const plotW = width - pad.left - pad.right;
    const plotH = height - pad.top - pad.bottom;

    // 背景
    ctx.fillStyle = '#fbfdff';
    ctx.fillRect(pad.left, pad.top, plotW, plotH);

    // 坐标系极值
    const maxCurrent = DEVICE_SPEC.maxCurrentUa; // 1300 μA
    const maxImp = 50; // 0 ~ 50 kΩ (高于 40 kΩ 标红区)

    // 40~50 kΩ 高阻抗警戒带
    const imp40Y = pad.top + plotH * (1 - 40 / maxImp);
    ctx.fillStyle = 'rgba(220, 38, 38, 0.06)';
    ctx.fillRect(pad.left, pad.top, plotW, imp40Y - pad.top);

    // 网格线 & 坐标轴刻度
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 1;
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';

    const gridSteps = 4;
    for (let i = 0; i <= gridSteps; i++) {
      const ratio = i / gridSteps;
      const y = pad.top + plotH * (1 - ratio);

      ctx.beginPath();
      ctx.moveTo(pad.left, y);
      ctx.lineTo(pad.left + plotW, y);
      ctx.stroke();

      // 左轴：电流 μA
      const curVal = Math.round(maxCurrent * ratio);
      ctx.fillStyle = '#0284c7';
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      ctx.fillText(`${curVal}`, pad.left - 8, y);

      // 右轴：阻抗 kΩ
      const impVal = Math.round(maxImp * ratio);
      ctx.fillStyle = '#d97706';
      ctx.textAlign = 'left';
      ctx.fillText(`${impVal}`, pad.left + plotW + 8, y);
    }

    // 40 kΩ 虚线参考线
    ctx.save();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = 'rgba(220, 38, 38, 0.45)';
    ctx.beginPath();
    ctx.moveTo(pad.left, imp40Y);
    ctx.lineTo(pad.left + plotW, imp40Y);
    ctx.stroke();
    ctx.restore();

    // 轴单位标签
    ctx.font = '11px "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif';
    ctx.fillStyle = '#0284c7';
    ctx.textAlign = 'left';
    ctx.fillText('电流 (μA)', pad.left, 12);

    ctx.fillStyle = '#d97706';
    ctx.textAlign = 'right';
    ctx.fillText('阻抗 (kΩ · 红线=40kΩ)', pad.left + plotW, 12);

    // 边框
    ctx.strokeStyle = '#cbd5e1';
    ctx.strokeRect(pad.left, pad.top, plotW, plotH);

    if (this.points.length === 0) {
      ctx.fillStyle = '#94a3b8';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '13px "PingFang SC", "Microsoft YaHei UI", system-ui, sans-serif';
      ctx.fillText('等待设备上报实时电流与阻抗数据...', pad.left + plotW / 2, pad.top + plotH / 2);
      ctx.restore();
      return;
    }

    const tMin = this.points[0].t;
    const tMax = Math.max(tMin + 10, this.points[this.points.length - 1].t);
    const xOf = (t) => pad.left + ((t - tMin) / (tMax - tMin)) * plotW;
    const yCurrent = (v) => pad.top + plotH * (1 - Math.max(0, Math.min(maxCurrent, v)) / maxCurrent);
    const yImp = (v) => pad.top + plotH * (1 - Math.max(0, Math.min(maxImp, v)) / maxImp);

    // 底部时间刻度
    ctx.fillStyle = '#64748b';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'top';
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace';
    for (let i = 0; i <= 4; i++) {
      const t = tMin + ((tMax - tMin) * i) / 4;
      const x = xOf(t);
      ctx.fillText(formatDurationMMSS(t), x, pad.top + plotH + 6);
    }

    // 绘制电流填充面积 + 折线
    const curPoints = this.points.filter((p) => Number.isFinite(p.currentUa));
    if (curPoints.length > 0) {
      ctx.beginPath();
      curPoints.forEach((p, idx) => {
        const x = xOf(p.t);
        const y = yCurrent(p.currentUa);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = '#0284c7';
      ctx.lineWidth = 2.2;
      ctx.stroke();

      // 渐变填充
      const last = curPoints[curPoints.length - 1];
      const first = curPoints[0];
      ctx.lineTo(xOf(last.t), pad.top + plotH);
      ctx.lineTo(xOf(first.t), pad.top + plotH);
      ctx.closePath();
      const grad = ctx.createLinearGradient(0, pad.top, 0, pad.top + plotH);
      grad.addColorStop(0, 'rgba(2, 132, 199, 0.22)');
      grad.addColorStop(1, 'rgba(2, 132, 199, 0.01)');
      ctx.fillStyle = grad;
      ctx.fill();
    }

    // 绘制阻抗折线（99 kΩ 开路点截顶至 50 kΩ 并标红点）
    const impPoints = this.points.filter((p) => Number.isFinite(p.impedanceKohm));
    if (impPoints.length > 0) {
      ctx.beginPath();
      impPoints.forEach((p, idx) => {
        const x = xOf(p.t);
        const y = yImp(p.impedanceKohm);
        if (idx === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      });
      ctx.strokeStyle = '#d97706';
      ctx.lineWidth = 2;
      ctx.stroke();

      // 标记超限或最新点
      const lastImp = impPoints[impPoints.length - 1];
      ctx.beginPath();
      ctx.arc(xOf(lastImp.t), yImp(lastImp.impedanceKohm), 3.8, 0, Math.PI * 2);
      ctx.fillStyle = lastImp.impedanceKohm > 40 ? '#dc2626' : '#d97706';
      ctx.fill();
    }

    if (curPoints.length > 0) {
      const lastCur = curPoints[curPoints.length - 1];
      ctx.beginPath();
      ctx.arc(xOf(lastCur.t), yCurrent(lastCur.currentUa), 3.8, 0, Math.PI * 2);
      ctx.fillStyle = '#0284c7';
      ctx.fill();
    }

    ctx.restore();
  }
}
