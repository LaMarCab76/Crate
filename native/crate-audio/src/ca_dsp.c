#include "ca_dsp.h"

#include <math.h>

void ca_dsp_peaking_coeffs(ca_biquad_coeffs *c, double sample_rate, double center_hz,
                           double gain_db, double bandwidth_octaves) {
  const double pi = 3.14159265358979323846;
  double nyquist = sample_rate / 2.0;
  if (center_hz >= nyquist) center_hz = nyquist - 1.0;
  if (center_hz < 1.0) center_hz = 1.0;
  if (bandwidth_octaves <= 0.0) bandwidth_octaves = 1.0;

  double A = pow(10.0, gain_db / 40.0);
  double w0 = 2.0 * pi * center_hz / sample_rate;
  double sw = sin(w0);
  double cw = cos(w0);
  double alpha = sw * sinh(log(2.0) / 2.0 * bandwidth_octaves * w0 / sw);

  double a0 = 1.0 + alpha / A;
  c->b0 = (1.0 + alpha * A) / a0;
  c->b1 = (-2.0 * cw) / a0;
  c->b2 = (1.0 - alpha * A) / a0;
  c->a1 = (-2.0 * cw) / a0;
  c->a2 = (1.0 - alpha / A) / a0;
}

void ca_dsp_biquad_process(const ca_biquad_coeffs *restrict c, ca_biquad_state *restrict states,
                           float *restrict samples, uint32_t frames, int channels) {
  const double b0 = c->b0;
  const double b1 = c->b1;
  const double b2 = c->b2;
  const double a1 = c->a1;
  const double a2 = c->a2;

  if (channels == 2) {
    double z1_0 = states[0].z1, z2_0 = states[0].z2;
    double z1_1 = states[1].z1, z2_1 = states[1].z2;
    float *restrict p = samples;
    for (uint32_t i = 0; i < frames; i++, p += 2) {
      double x0 = p[0];
      double x1 = p[1];
      double y0 = b0 * x0 + z1_0;
      double y1 = b0 * x1 + z1_1;
      z1_0 = b1 * x0 - a1 * y0 + z2_0;
      z1_1 = b1 * x1 - a1 * y1 + z2_1;
      z2_0 = b2 * x0 - a2 * y0;
      z2_1 = b2 * x1 - a2 * y1;
      p[0] = (float)y0;
      p[1] = (float)y1;
    }
    /* Flush denormals so a silent tail can't slow the callback down. */
    if (fabs(z1_0) < 1e-30) z1_0 = 0.0;
    if (fabs(z2_0) < 1e-30) z2_0 = 0.0;
    if (fabs(z1_1) < 1e-30) z1_1 = 0.0;
    if (fabs(z2_1) < 1e-30) z2_1 = 0.0;
    states[0].z1 = z1_0;
    states[0].z2 = z2_0;
    states[1].z1 = z1_1;
    states[1].z2 = z2_1;
    return;
  }
  if (channels == 1) {
    double z1 = states[0].z1;
    double z2 = states[0].z2;
    for (uint32_t i = 0; i < frames; i++) {
      double x = samples[i];
      double y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2;
      z2 = b2 * x - a2 * y;
      samples[i] = (float)y;
    }
    if (fabs(z1) < 1e-30) z1 = 0.0;
    if (fabs(z2) < 1e-30) z2 = 0.0;
    states[0].z1 = z1;
    states[0].z2 = z2;
    return;
  }
  for (int ch = 0; ch < channels; ch++) {
    double z1 = states[ch].z1;
    double z2 = states[ch].z2;
    float *p = samples + ch;
    for (uint32_t i = 0; i < frames; i++, p += channels) {
      double x = *p;
      double y = b0 * x + z1;
      z1 = b1 * x - a1 * y + z2;
      z2 = b2 * x - a2 * y;
      *p = (float)y;
    }
    /* Flush denormals so a silent tail can't slow the callback down. */
    if (fabs(z1) < 1e-30) z1 = 0.0;
    if (fabs(z2) < 1e-30) z2 = 0.0;
    states[ch].z1 = z1;
    states[ch].z2 = z2;
  }
}

void ca_dsp_levels(const float *restrict samples, uint32_t frames, int channels, float out[4]) {
  if (frames == 0 || channels <= 0) {
    out[0] = out[1] = out[2] = out[3] = 0.0f;
    return;
  }
  if (channels == 2) {
    double peak0 = 0.0, peak1 = 0.0;
    double sum0 = 0.0, sum1 = 0.0;
    const float *restrict p = samples;
    for (uint32_t i = 0; i < frames; i++, p += 2) {
      double v0 = p[0], v1 = p[1];
      double a0 = fabs(v0), a1 = fabs(v1);
      if (a0 > peak0) peak0 = a0;
      if (a1 > peak1) peak1 = a1;
      sum0 += v0 * v0;
      sum1 += v1 * v1;
    }
    out[0] = (float)peak0;
    out[1] = (float)peak1;
    out[2] = (float)sqrt(sum0 / (double)frames);
    out[3] = (float)sqrt(sum1 / (double)frames);
    return;
  }
  if (channels == 1) {
    double peak0 = 0.0, sum0 = 0.0;
    for (uint32_t i = 0; i < frames; i++) {
      double v = samples[i];
      double a = fabs(v);
      if (a > peak0) peak0 = a;
      sum0 += v * v;
    }
    float peak = (float)peak0;
    float rms = (float)sqrt(sum0 / (double)frames);
    out[0] = peak;
    out[1] = peak;
    out[2] = rms;
    out[3] = rms;
    return;
  }
  double peak0 = 0.0, peak1 = 0.0;
  double sum0 = 0.0, sum1 = 0.0;
  for (uint32_t i = 0; i < frames; i++) {
    const float *frame = samples + (uint64_t)i * (uint64_t)channels;
    int c = 0;
    for (; c + 1 < channels; c += 2) {
      double v0 = frame[c], v1 = frame[c + 1];
      double a0 = fabs(v0), a1 = fabs(v1);
      if (a0 > peak0) peak0 = a0;
      if (a1 > peak1) peak1 = a1;
      sum0 += v0 * v0;
      sum1 += v1 * v1;
    }
    if (c < channels) {
      double v0 = frame[c];
      double a0 = fabs(v0);
      if (a0 > peak0) peak0 = a0;
      sum0 += v0 * v0;
    }
  }
  uint64_t count0 = (uint64_t)frames * (uint64_t)((channels + 1) / 2);
  uint64_t count1 = (uint64_t)frames * (uint64_t)(channels / 2);
  out[0] = (float)peak0;
  out[1] = (float)peak1;
  out[2] = count0 ? (float)sqrt(sum0 / (double)count0) : 0.0f;
  out[3] = count1 ? (float)sqrt(sum1 / (double)count1) : 0.0f;
}

void ca_dsp_dither(float *samples, uint32_t count, int bits, uint32_t *rng) {
  if (bits <= 0 || bits >= 24) return;
  const float lsb = 1.0f / (float)(1u << (bits - 1));
  const float scale = lsb / 4294967296.0f;
  for (uint32_t i = 0; i < count; i++) {
    float r1 = (float)ca_dsp_random(rng);
    float r2 = (float)ca_dsp_random(rng);
    samples[i] += (r1 - r2) * scale;
  }
}

void ca_dsp_to_s16(const float *restrict in, int16_t *restrict out, uint32_t count) {
  for (uint32_t i = 0; i < count; i++) {
    double v = nearbyint((double)in[i] * 32768.0);
    if (v > 32767.0) v = 32767.0;
    else if (v < -32768.0) v = -32768.0;
    out[i] = (int16_t)v;
  }
}

void ca_dsp_to_s24(const float *restrict in, uint8_t *restrict out, uint32_t count) {
  for (uint32_t i = 0; i < count; i++) {
    double v = nearbyint((double)in[i] * 8388608.0);
    if (v > 8388607.0) v = 8388607.0;
    else if (v < -8388608.0) v = -8388608.0;
    int32_t s = (int32_t)v;
    out[i * 3] = (uint8_t)(s & 0xff);
    out[i * 3 + 1] = (uint8_t)((s >> 8) & 0xff);
    out[i * 3 + 2] = (uint8_t)((s >> 16) & 0xff);
  }
}

void ca_dsp_to_s32(const float *restrict in, int32_t *restrict out, uint32_t count) {
  for (uint32_t i = 0; i < count; i++) {
    double v = nearbyint((double)in[i] * 2147483648.0);
    if (v > 2147483647.0) v = 2147483647.0;
    else if (v < -2147483648.0) v = -2147483648.0;
    out[i] = (int32_t)v;
  }
}
