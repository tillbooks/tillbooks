/*
 * Golden-vector signer for the EBICS X002 AuthSignature, built on an implementation INDEPENDENT of the
 * wire: the Apache Santuario canonicaliser the JDK bundles (java.xml.crypto, internal package) and the
 * JDK's own SHA256withRSA. The wire's inclusive C14N, digest and signature must reproduce its output
 * byte for byte (test/golden-vectors.test.mjs). A36 section 8 names xmlsec1 for this; xmlsec1 is not
 * installed on the build box and no system software is installed for it, so the JDK is the independent
 * implementation (the round-3 design critic measured the M2 defect with the same library).
 *
 * Usage (run by test/ebics-wire/golden-tool/generate.mjs, not by the gate):
 *   java --add-exports java.xml.crypto/com.sun.org.apache.xml.internal.security=ALL-UNNAMED \
 *        --add-exports java.xml.crypto/com.sun.org.apache.xml.internal.security.c14n=ALL-UNNAMED \
 *        test/ebics-wire/golden-tool/Golden.java <pkcs8-private-key.pem> <document.xml>...
 * Each document carries an AuthSignature whose ds:DigestValue and ds:SignatureValue are empty. For each,
 * one line is printed: "<file> <DigestValue> <SignatureValue> <base64 of the canonical SignedInfo>".
 *
 * The digest input is the XPointer node-set `//*[@authenticate='true']`: every topmost element whose
 * unqualified `authenticate` attribute is exactly "true", each canonicalised as a subtree with inclusive
 * C14N 1.0 without comments (Santuario renders the inherited namespace declarations on the apex), in
 * document order. A fresh Canonicalizer is used per call: the JDK's instance keeps namespace state
 * between calls (measured: a second canonicalizeSubtree on one instance drops inherited declarations).
 */

import com.sun.org.apache.xml.internal.security.c14n.Canonicalizer;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Paths;
import java.security.KeyFactory;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.Signature;
import java.security.spec.PKCS8EncodedKeySpec;
import java.util.ArrayList;
import java.util.Base64;
import java.util.List;
import javax.xml.parsers.DocumentBuilderFactory;
import org.w3c.dom.Document;
import org.w3c.dom.Element;
import org.w3c.dom.Node;

public class Golden {
  static final String DS = "http://www.w3.org/2000/09/xmldsig#";

  public static void main(String[] args) throws Exception {
    com.sun.org.apache.xml.internal.security.Init.init();
    PrivateKey key = readKey(args[0]);
    for (int i = 1; i < args.length; i++) {
      Document doc = parse(new File(args[i]));
      List<Element> marked = new ArrayList<>();
      collect(doc.getDocumentElement(), marked);
      ByteArrayOutputStream all = new ByteArrayOutputStream();
      for (Element e : marked) canonicalizer().canonicalizeSubtree(e, all);
      String digest = Base64.getEncoder().encodeToString(MessageDigest.getInstance("SHA-256").digest(all.toByteArray()));
      ((Element) doc.getElementsByTagNameNS(DS, "DigestValue").item(0)).setTextContent(digest);
      ByteArrayOutputStream signedInfo = new ByteArrayOutputStream();
      canonicalizer().canonicalizeSubtree(doc.getElementsByTagNameNS(DS, "SignedInfo").item(0), signedInfo);
      Signature signer = Signature.getInstance("SHA256withRSA");
      signer.initSign(key);
      signer.update(signedInfo.toByteArray());
      String signature = Base64.getEncoder().encodeToString(signer.sign());
      System.out.println(
          new File(args[i]).getName() + " " + digest + " " + signature + " " + Base64.getEncoder().encodeToString(signedInfo.toByteArray()));
    }
  }

  static Canonicalizer canonicalizer() throws Exception {
    return Canonicalizer.getInstance(Canonicalizer.ALGO_ID_C14N_OMIT_COMMENTS);
  }

  static void collect(Element e, List<Element> out) {
    if (e.hasAttributeNS(null, "authenticate") && "true".equals(e.getAttributeNS(null, "authenticate"))) {
      out.add(e);
      return;
    }
    for (Node n = e.getFirstChild(); n != null; n = n.getNextSibling()) {
      if (n instanceof Element) collect((Element) n, out);
    }
  }

  static Document parse(File file) throws Exception {
    DocumentBuilderFactory f = DocumentBuilderFactory.newInstance();
    f.setNamespaceAware(true);
    f.setFeature("http://apache.org/xml/features/disallow-doctype-decl", true);
    return f.newDocumentBuilder().parse(file);
  }

  static PrivateKey readKey(String path) throws Exception {
    String pem = new String(Files.readAllBytes(Paths.get(path)), StandardCharsets.US_ASCII)
        .replaceAll("-----[A-Z ]+-----", "")
        .replaceAll("\\s", "");
    return KeyFactory.getInstance("RSA").generatePrivate(new PKCS8EncodedKeySpec(Base64.getDecoder().decode(pem)));
  }
}
