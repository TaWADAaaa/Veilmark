"""RFC message reconstruction, with no original routing or attachment payloads."""

from email import policy
from email.message import EmailMessage
from email.parser import BytesParser
from pathlib import Path

from lxml import html

from format_base import Document, FormatError, capsule_value


LIMIT = 64 * 1024 * 1024
HEADERS = {"from":"De","to":"Para","cc":"Cc","bcc":"Cco","reply-to":"Responder a","sender":"Remitente"}
CAP_HEADER = "X-Veilmark-Capsule"


def readable_body(message) -> str:
    part = message.get_body(preferencelist=("plain","html"))
    if part is None:
        return ""
    try:
        content = part.get_content()
    except (LookupError,UnicodeError) as err:
        raise FormatError("No se pudo leer la codificación del correo.") from err
    if part.get_content_type() == "text/html" and content.strip():
        document = html.document_fromstring(content,parser=html.HTMLParser(no_network=True,remove_comments=True))
        for node in list(document.xpath("//script|//style|//iframe|//object|//head")):
            node.drop_tree()
        content = document.text_content()
    return content.replace("\r\n","\n").replace("\r","\n").rstrip("\n")


class MailDocument(Document):
    def __init__(self,path: Path):
        super().__init__("eml",[])
        if path.stat().st_size > LIMIT:
            raise FormatError("El correo excede el máximo de 64 MiB.")
        with path.open("rb") as stream:
            source = BytesParser(policy=policy.default).parse(stream)
        if source.defects or not list(source.keys()):
            raise FormatError("El archivo no contiene un correo MIME completo.")
        capsules = source.get_all(CAP_HEADER,[])
        self.capsule = capsule_value("".join(str(capsules[0]).split())) if len(capsules) == 1 else None
        contact_lines = [f"{label}: {value}" for header,label in HEADERS.items() for value in source.get_all(header,[])]
        subject = str(source.get("Subject",""))
        body = readable_body(source)
        if contact_lines:
            body = "\n".join(contact_lines) + ("\n\n"+body if body else "")
        self.blocks = [subject,body]
        self.warnings = ["El correo se reconstruye en texto plano. Direcciones y nombres se ponen en el cuerpo; se omiten adjuntos, estructura MIME y metadatos de envío."]

    def _write(self,path,edits,updated,capsule):
        output = EmailMessage(policy=policy.SMTP)
        output["Subject"] = updated[0]
        if capsule:
            output[CAP_HEADER] = " ".join(capsule[offset:offset+64] for offset in range(0,len(capsule),64))
        output.set_content(updated[1],charset="utf-8")
        path.write_bytes(output.as_bytes())
        return bool(capsule)

    def _verify(self,path,capsule):
        if MailDocument(path).capsule != capsule:
            raise FormatError("No se pudo comprobar la cápsula del correo MIME generado.")
