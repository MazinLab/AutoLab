# Record measurements and analyses from Python (2026-11-12)

`labdata` no longer needs the artifact store mounted on the instrument PC.
With `AUTOLAB_URL` set on a tailnet machine:

```python
import labdata

run = labdata.log_measurement(
    "FL-A power sweep", setup="ES-2026-0009", device="DEV-2026-0005",
    results={"n_resonators": 384, "qi_median": 2.1e5},
    figures=[fig], files=["fits.parquet"],
)
labdata.log_analysis("Mattis-Bardeen fit", source=run, results={"tc_k": 1.28})
```

- Figures (anything with `savefig`) and files are uploaded and show on the
  record's page. `log_analysis` records the current git commit.
- If the catalog is unreachable the call is kept in a local spool and
  `python -m labdata flush` sends it later. A machine that is off the
  tailnet keeps its entries pending instead of discarding them.
- `save()` uploads its HDF5 or Parquet file over HTTP unless
  `AUTOLAB_STORAGE_DIR` is set.
- Runs made through `labdata` now use the same links as the web forms:
  `refers_to` the device, `measured_in` the setup, `performed_on` the
  instrument.

README, "Instrument data".
