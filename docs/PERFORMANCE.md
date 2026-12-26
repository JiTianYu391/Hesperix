# Performance

`npm run bench` drives the real interface with 5000 messages, two thirds of them Markdown with code, lists and mixed Chinese and English text. Each figure covers input parsing, layout, painting and diffing; the terminal's own drawing is not included.

Measured on 2026-12-26: 160×50 cells, Node 22.24.0, Linux, Intel Xeon 2.80 GHz (cloud VM).

| Action | p50 | p95 | max |
| --- | --- | --- | --- |
| Type a character | 1.6 ms | 4.1 ms | 22.5 ms |
| Wheel up | 2.2 ms | 3.2 ms | 7.9 ms |
| Wheel down | 2.1 ms | 2.7 ms | 3.7 ms |
| Jump with the scrollbar | 3.4 ms | 4.6 ms | 4.8 ms |
| Stream a piece of text | 1.8 ms | 3.9 ms | 6.3 ms |

Opening the conversation took 8 ms. Heights of off-screen messages are measured afterwards in 6–8 ms slices, about 0.5 s in total.
