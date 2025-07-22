@echo off

IF NOT EXIST log.txt (
  echo. > log.txt
  echo arquivo log.txt criado!
)
IF NOT EXIST pages (
	mkdir pages
	cd pages
	mkdir saved
	mkdir extracted
  mkdir markdowned
	cd ..
)

echo == %date% - %time% >> log.txt

echo.

npm run start -- %1 >> log.txt
