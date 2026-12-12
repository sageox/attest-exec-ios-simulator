---
aliases:
  verification:
    - "About is visible"
---

# Verify About

```yaml runspec=verification
version: 2
source: {kind: verification, id: about-visible}
operations:
  - call: {surface: mobile, module: settings, verb: aboutVisible}
    assert:
      - expr: .status == "completed"
        check: the screen was read
      - expr: .data.visible == true
        check: About is visible
      - expr: .data.captured == true
        check: the resulting screen was captured
```
