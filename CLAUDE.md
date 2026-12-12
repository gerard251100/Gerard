
## Railway
- NUNCA usar cloud agents de Railway: no correr railway code, railway ca ni railway ca task. Cobran como VMs.
- Para publicar cambios usar solo railway.cmd up desde esta carpeta, y despues git push a master como respaldo.
- NO publicar con Ctrl+K / "Deploy Latest Commit" en el panel de Railway (se sospecha que eso creaba los cloud agents).
- Flujo de publicacion: Claude sube los cambios a GitHub (master); el dueno hace git pull en su PC y luego railway.cmd up desde esa carpeta.
- Al avisar que un cambio esta listo, indicar ese flujo (git pull + railway.cmd up), nunca Ctrl+K / Deploy Latest Commit.
- No crear ni borrar servicios ni bases de datos en Railway sin preguntar.
