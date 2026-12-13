# Sample LanceDB generator.
#
# LanceDB OSS is an embedded library, not a server: this image only runs a
# Python script that writes a LanceDB directory into /out (bind-mounted from
# the host). yarimochi then reads that directory from the host.
#
# This is a stopgap until `yarimochi make-sample` exists (docs/handover.md).
FROM python:3.12-slim

RUN pip install --no-cache-dir \
        lancedb==0.42.1 \
        pylance==15.0.0 \
        pyarrow==26.0.1 \
        numpy==2.5.5 \
        onnxruntime==1.32.0 \
        tokenizers==0.23.3

WORKDIR /app
COPY make_sample.py jqara.py .

ENTRYPOINT ["python", "make_sample.py"]
CMD ["/out"]
