---
aliases:
  primary:
    - "{persona} opens General in Settings"
---

# Open General

```yaml runspec=primary
version: 2
source: {kind: action, id: open-general}
operations:
  - call: {surface: mobile, module: settings, verb: openGeneral}
    assert:
      - expr: .status == "completed"
        check: Settings launched
      - expr: .data.tapped == true
        check: General was tapped
```
